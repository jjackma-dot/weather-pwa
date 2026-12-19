// 강수 날씨 PWA: 현재 위치 또는 검색한 장소의 Open-Meteo 예보를 보여 줌
(function () {
  "use strict";
  const DEFAULT = { lat: 36.355, lon: 127.344, place: "대전 유성구 봉명동" };
  const KEY = "wx-last";       // 마지막으로 본 날씨
  const SEL = "wx-sel";        // 지금 보는 장소: {mode:"gps"} 또는 {mode:"place", lat, lon, name}
  const RECENT = "wx-recent";  // 최근 조회한 장소 (최대 8개)
  const VIEW = "wx-view";      // 강수 또는 기온 화면: "rain" | "temp"
  const STALE = 15 * 60 * 1000;
  // 기상청 단기예보 중계 서버(Cloudflare Worker) 주소. 비어 있으면 Open-Meteo만 씀
  const KMA_PROXY = "https://kma-proxy.jjackma.workers.dev";
  const $ = id => document.getElementById(id);
  let busy = false;

  const get = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  const sel = () => get(SEL, { mode: "gps" });

  function locate() {
    return new Promise(resolve => {
      if (!("geolocation" in navigator)) return resolve({ error: "unsupported" });
      navigator.geolocation.getCurrentPosition(
        p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
        e => resolve({ error: e.code === 1 ? "denied" : "failed" }),
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 10 * 60 * 1000 }
      );
    });
  }

  async function fetchWeather(lat, lon) {
    const url = "https://api.open-meteo.com/v1/forecast?latitude=" + lat.toFixed(4) + "&longitude=" + lon.toFixed(4) +
      "&current=temperature_2m,weather_code,is_day" +
      "&hourly=temperature_2m,weather_code,cloud_cover,precipitation,precipitation_probability" +
      "&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_sum,precipitation_probability_max" +
      "&forecast_days=8&timezone=auto&timeformat=unixtime";
    const r = await fetch(url);
    if (!r.ok) throw new Error("weather " + r.status);
    const j = await r.json();
    if (!j.hourly || !j.daily || !j.current) throw new Error("weather shape");
    return j;
  }

  // 기상청 단기예보: 한국 안에서만, 8초 안에 오지 않으면 건너뜀
  // 기상청 자료는 한국에서만: 나라를 알면 나라로(kr), 모르면 좌표 범위로 판단
  async function fetchKma(lat, lon, cc) {
    if (!KMA_PROXY || (cc && cc !== "kr") || lat < 32 || lat > 39.5 || lon < 123.5 || lon > 132) return null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(KMA_PROXY.replace(/\/$/, "") + "/?lat=" + lat.toFixed(4) + "&lon=" + lon.toFixed(4), { signal: ctl.signal });
      if (!r.ok) throw new Error("kma " + r.status);
      const j = await r.json();
      if (!Array.isArray(j.items)) throw new Error("kma shape");
      return j;
    } finally {
      clearTimeout(timer);
    }
  }

  // OpenStreetMap 주소 → "유성구 봉명동" 같은 짧은 이름
  function shortName(a, fallback) {
    const gu = a.borough || a.city_district || a.county || "";
    const dong = a.quarter || a.suburb || a.neighbourhood || a.village || a.hamlet || "";
    return [gu, dong].filter(Boolean).join(" ") || a.city || a.town || a.province || a.state || fallback || "";
  }

  async function fetchPlace(lat, lon) {
    const url = "https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=16&accept-language=ko&lat=" +
      lat.toFixed(4) + "&lon=" + lon.toFixed(4);
    const r = await fetch(url);
    if (!r.ok) throw new Error("place " + r.status);
    const a = (await r.json()).address || {};
    const name = shortName(a);
    if (!name) throw new Error("place empty");
    return { name, cc: a.country_code || "" };
  }

  // 행정구역 단계: 1 도·광역시, 2 시·군, 3 구·읍·면, 4 동·리
  const LEVEL = { state: 1, province: 1, city: 2, county: 2, borough: 3, city_district: 3, town: 3, municipality: 3, quarter: 4, suburb: 4, village: 4, neighbourhood: 4, hamlet: 4 };
  const uniq = arr => arr.filter((v, i) => v && arr.indexOf(v) === i);
  function adminPath(a, upto) {
    return uniq([a.province || a.state, a.city || a.county, a.borough || a.city_district || a.town || a.municipality,
      a.quarter || a.suburb || a.village || a.neighbourhood || a.hamlet].slice(0, upto));
  }

  // 동·도로·건물·가게 등 자세한 장소 검색 (OpenStreetMap)
  async function searchDetailed(q) {
    const r = await fetch("https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=8&accept-language=ko&q=" + encodeURIComponent(q));
    if (!r.ok) throw new Error("search " + r.status);
    const list = await r.json();
    return (Array.isArray(list) ? list : []).map(p => {
      const a = p.address || {};
      const level = LEVEL[p.addresstype];
      const area = !!level && (p.category === "boundary" || p.category === "place");
      const title = p.name || String(p.display_name || "").split(",")[0] || q;
      return area
        ? { lat: Number(p.lat), lon: Number(p.lon), cc: a.country_code || "", area, level, name: adminPath(a, level).join(" ") || title, sub: "" }
        : { lat: Number(p.lat), lon: Number(p.lon), cc: a.country_code || "", area, level: 9, name: title, sub: adminPath(a, 4).join(" ") };
    }).filter(p => isFinite(p.lat) && isFinite(p.lon));
  }

  async function searchPlaces(q) {
    const all = await searchDetailed(q);
    // 행정구역(도·시·구·동)을 큰 단위부터 먼저, 그다음 자세한 장소
    all.sort((x, y) => x.level - y.level);
    const out = [];
    for (const p of all) {
      const dup = out.some(o => o.name === p.name || (o.area && p.area && Math.abs(o.lat - p.lat) < 0.03 && Math.abs(o.lon - p.lon) < 0.03 && o.name.split(" ").pop() === p.name.split(" ").pop()));
      if (!dup) out.push(p);
    }
    return out.slice(0, 10);
  }

  const t = v => Math.round(v) + "°";
  const mm = v => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + "mm";
  const mmShort = v => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);
  const hhmm = ms => new Date(ms).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });

  function render(s) {
    const gps = sel().mode === "gps";
    $("placeIcon").textContent = gps ? "📍" : "🔎";
    $("placeName").textContent = s.place || (gps ? "현재 위치" : "선택한 장소");
    $("toGps").hidden = gps;
    if (!s.data) return;
    const m = WX.buildModel(s.data, Date.now());
    $("nowIcon").textContent = WX.icon(m.now.code, m.now.isDay);
    $("nowTemp").textContent = t(m.now.temp);
    $("nowWord").textContent = WX.word(m.now.code);
    $("hiLo").textContent = "최고 " + t(m.today.max) + " · 최저 " + t(m.today.min);
    $("rain48").textContent = "48시간 강수 " + (m.approx48 ? "약 " : "") + mm(m.total48);
    const n = m.nextRain;
    $("nextRain").textContent = "☔ " + (!n ? "일주일간 비 소식 없음"
      : n.now ? "지금부터 비 소식 (" + n.prob + "%)"
      : n.day + " " + n.hour + "시쯤 비 소식 (" + n.prob + "%)");
    renderChart(m.hours);
    renderWeek(m.days);
    renderTempChart(m.hours);
    renderWeekTemp(m.days);
    $("updated").textContent = "업데이트 " + hhmm(s.at);
    const until = s.data.kmaUntil;
    $("credit").textContent = until
      ? "강수: 기상청 단기예보(" + dayHour(until) + "까지), 이후 Open-Meteo · 지명: OpenStreetMap"
      : "날씨: Open-Meteo" + (KMA_PROXY && s.kmaFailed ? " (기상청 자료를 받지 못함)" : "") + " · 지명: OpenStreetMap";
  }

  function dayHour(ms) {
    const d = new Date(ms);
    return (d.getMonth() + 1) + "/" + d.getDate() + " " + d.getHours() + "시";
  }

  function setView(v) {
    v = v === "temp" ? "temp" : "rain";
    put(VIEW, v);
    for (const el of document.querySelectorAll("[data-view]")) el.hidden = el.dataset.view !== v;
    for (const b of document.querySelectorAll(".seg button")) b.setAttribute("aria-pressed", String(b.dataset.set === v));
  }

  function renderTempChart(hours) {
    const W = 600, H = 190, top = 26, base = 150, left = 4, right = 4;
    const pts = hours.filter(h => h.temp != null);
    if (!pts.length) { $("chartTemp").textContent = ""; return; }
    const lo = Math.min(...pts.map(h => h.temp)), hi = Math.max(...pts.map(h => h.temp));
    const stepC = hi - lo > 12 ? 5 : 2;
    const yMin = Math.floor((lo - 1) / stepC) * stepC, yMax = Math.ceil((hi + 1) / stepC) * stepC;
    const n = hours.length || 1, step = (W - left - right) / n;
    const x = i => left + i * step + step / 2;
    const y = c => base - ((c - yMin) / (yMax - yMin)) * (base - top);
    let s = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="48시간 기온">';
    for (let v = yMin; v <= yMax; v += stepC) {
      s += '<line class="' + (v === 0 ? "zero" : "tick") + '" x1="0" x2="' + W + '" y1="' + y(v).toFixed(1) + '" y2="' + y(v).toFixed(1) + '"/>';
      s += '<text class="axis" x="' + (W - 2) + '" y="' + (y(v) - 3).toFixed(1) + '" text-anchor="end">' + v + "°</text>";
    }
    const line = [];
    hours.forEach((h, i) => {
      if (h.hour % 6 === 0) {
        const xs = left + i * step;
        if (h.hour === 0 && i > 0) s += '<line class="daysep" x1="' + xs.toFixed(1) + '" x2="' + xs.toFixed(1) + '" y1="' + top + '" y2="' + base + '"/>';
        s += '<text class="axis" x="' + (xs + 1).toFixed(1) + '" y="' + (base + 18) + '">' + (h.hour === 0 ? "0시▸" : h.hour + "시") + "</text>";
      }
      if (h.temp == null) return;
      line.push(x(i).toFixed(1) + "," + y(h.temp).toFixed(1));
      if (h.hour % 3 === 0) {
        s += '<circle class="dot" cx="' + x(i).toFixed(1) + '" cy="' + y(h.temp).toFixed(1) + '" r="3"/>';
        s += '<text class="tval" x="' + x(i).toFixed(1) + '" y="' + (y(h.temp) - 8).toFixed(1) + '" text-anchor="middle">' + Math.round(h.temp) + "°</text>";
      }
    });
    if (line.length > 1) s += '<polyline class="tline" points="' + line.join(" ") + '"/>';
    s += "</svg>";
    $("chartTemp").innerHTML = s;
  }

  function dayHead(row, d) {
    const th = document.createElement("th");
    th.className = "day" + (d.weekend ? " weekend" : "");
    th.scope = "row";
    th.append(d.name);
    const small = document.createElement("small");
    small.textContent = d.date;
    th.appendChild(small);
    row.appendChild(th);
  }

  function renderWeekTemp(days) {
    const table = $("weekTemp");
    table.textContent = "";
    const head = table.insertRow();
    head.appendChild(document.createElement("th"));
    for (let h = 0; h < 24; h += 3) {
      const th = document.createElement("th");
      th.textContent = h + "시";
      head.appendChild(th);
    }
    const sumTh = document.createElement("th");
    sumTh.textContent = "최고/최저";
    sumTh.style.textAlign = "left";
    head.appendChild(sumTh);
    for (const d of days) {
      const row = table.insertRow();
      dayHead(row, d);
      for (const b of d.blocks) {
        const td = row.insertCell();
        td.className = "cell t" + WX.tempLevel(b.temp) + (b.past ? " past" : "") + (b.current ? " now" : "");
        if (!b.past && b.temp != null) td.textContent = Math.round(b.temp) + "°";
        td.setAttribute("aria-label", d.name + " " + b.hour + "시부터 3시간 평균 기온 " + (b.temp == null ? "정보 없음" : Math.round(b.temp) + "도"));
      }
      const sum = row.insertCell();
      sum.className = "sum";
      const bold = document.createElement("b");
      bold.textContent = t(d.max) + "/" + t(d.min);
      sum.appendChild(bold);
    }
  }

  function renderChart(hours) {
    const W = 600, H = 170, top = 10, base = 140, left = 4, right = 4;
    const n = hours.length || 1, step = (W - left - right) / n, bw = Math.max(2, step - 3);
    // 눈금: 1·2·5·10·20mm 중 4칸 이내가 되는 간격
    const peak = Math.max(0, ...hours.map(h => h.rain || 0));
    const stepMm = [1, 2, 5, 10, 20, 50].find(v => peak / v <= 4) || 100;
    const maxRain = Math.max(2, Math.ceil(peak / stepMm) * stepMm);
    const y = v => base - (v / maxRain) * (base - top);
    const yp = p => base - (p / 100) * (base - top);
    let s = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="48시간 강수량과 강수확률">';
    s += '<line class="grid" x1="0" x2="' + W + '" y1="' + base + '" y2="' + base + '"/>';
    for (let v = stepMm; v <= maxRain; v += stepMm) {
      s += '<line class="tick" x1="0" x2="' + W + '" y1="' + y(v).toFixed(1) + '" y2="' + y(v).toFixed(1) + '"/>';
      s += '<text class="axis" x="' + (W - 2) + '" y="' + (y(v) - 3).toFixed(1) + '" text-anchor="end">' + v + "mm</text>";
    }
    const pts = [];
    hours.forEach((h, i) => {
      const x = left + i * step;
      if (h.rain > 0) s += '<rect class="bar' + (h.under1 ? " u1" : "") + '" x="' + (x + 1.5).toFixed(1) + '" y="' + y(h.rain).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (base - y(h.rain)).toFixed(1) + '" rx="1.5"/>';
      if (h.prob != null) pts.push((x + step / 2).toFixed(1) + "," + yp(h.prob).toFixed(1));
      if (h.hour % 6 === 0) {
        if (h.hour === 0 && i > 0) s += '<line class="daysep" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + top + '" y2="' + base + '"/>';
        s += '<text class="axis" x="' + (x + 1).toFixed(1) + '" y="' + (base + 18) + '">' + (h.hour === 0 ? "0시▸" : h.hour + "시") + "</text>";
      }
    });
    if (pts.length > 1) s += '<polyline class="line" points="' + pts.join(" ") + '"/>';
    s += "</svg>";
    $("chart48").innerHTML = s;
  }

  const RAIN_WORD = ["비 없음", "약한 비", "보통 비", "강한 비", "매우 강한 비"];

  function renderWeek(days) {
    const table = $("week");
    table.textContent = "";
    const head = table.insertRow();
    head.appendChild(document.createElement("th"));
    for (let h = 0; h < 24; h += 3) {
      const th = document.createElement("th");
      th.textContent = h + "시";
      head.appendChild(th);
    }
    const sumTh = document.createElement("th");
    sumTh.textContent = "합계";
    sumTh.style.textAlign = "left";
    head.appendChild(sumTh);

    for (const d of days) {
      const row = table.insertRow();
      const th = document.createElement("th");
      th.className = "day" + (d.weekend ? " weekend" : "");
      th.scope = "row";
      th.append(d.name);
      const small = document.createElement("small");
      small.textContent = d.date;
      th.appendChild(small);
      row.appendChild(th);
      for (const b of d.blocks) {
        const td = row.insertCell();
        td.className = "cell r" + WX.rainLevel(b.max1h) + (b.sky ? " " + b.sky : "") + (b.past ? " past" : "") + (b.current ? " now" : "");
        if (!b.past && b.prob != null) {
          const pn = document.createElement("span");
          pn.className = "pn p" + Math.max(1, WX.level(b.prob));
          pn.textContent = String(b.prob);
          td.appendChild(pn);
          if (b.rain > 0) {
            const r = document.createElement("span");
            r.className = "mm";
            r.textContent = (b.approx ? "~" : "") + mmShort(b.rain);
            td.appendChild(r);
          }
        }
        td.setAttribute("aria-label", d.name + " " + b.hour + "시부터 3시간 강수확률 " + (b.prob == null ? "정보 없음" : b.prob + "%") + ", 강수량 " + mm(b.rain) + (b.rain > 0 ? ", " + RAIN_WORD[WX.rainLevel(b.max1h)] : b.sky ? ", " + (b.sky === "clear" ? "맑음" : "흐림") : ""));
        td.title = b.hour + "~" + (b.hour + 3) + "시 · " + (b.prob ?? "-") + "% · " + mm(b.rain);
      }
      const sum = row.insertCell();
      sum.className = "sum";
      const bold = document.createElement("b");
      bold.textContent = d.sum > 0 ? (d.approx ? "~" : "") + mm(d.sum) : "0mm";
      sum.appendChild(bold);
      sum.append(t(d.max) + "/" + t(d.min));
    }
  }

  async function refresh() {
    if (busy) return;
    busy = true;
    $("refresh").classList.add("spin");
    const cur = sel();
    const last = get(KEY, null);
    const same = last && last.data && last.mode === cur.mode && (cur.mode === "gps" || (last.lat === cur.lat && last.lon === cur.lon));
    let s = null, note = "";
    try {
      if (cur.mode === "place") {
        s = { mode: "place", lat: cur.lat, lon: cur.lon, place: cur.name, cc: cur.cc || "" };
      } else {
        const lastGps = get("wx-gps", null);
        s = { mode: "gps", ...(lastGps || DEFAULT) };
        const pos = await locate();
        if (pos.error) {
          note = lastGps ? "위치를 찾지 못해 마지막 위치 기준으로 보여 드려요." : "위치 권한이 없어 대전 유성구 봉명동 기준으로 보여 드려요.";
        } else {
          const moved = !lastGps || Math.abs(pos.lat - lastGps.lat) > 0.005 || Math.abs(pos.lon - lastGps.lon) > 0.005;
          s.lat = pos.lat; s.lon = pos.lon;
          if (moved) {
            try { const f = await fetchPlace(pos.lat, pos.lon); s.place = f.name; s.cc = f.cc; } catch { s.place = "현재 위치"; s.cc = ""; }
          }
          put("wx-gps", { lat: s.lat, lon: s.lon, place: s.place, cc: s.cc || "" });
        }
      }
      const [om, kma] = await Promise.all([fetchWeather(s.lat, s.lon), fetchKma(s.lat, s.lon, s.cc).catch(() => "fail")]);
      s.kmaFailed = kma === "fail";
      s.data = kma && kma !== "fail" ? WX.mergeKma(om, kma) : om;
      s.at = Date.now();
      put(KEY, s);
    } catch (e) {
      note = "날씨를 불러오지 못했어요. 잠시 후 새로 고침을 눌러 주세요." + (same ? " 지금은 " + hhmm(last.at) + " 기준이에요." : "");
      s = same ? last : { ...(s || {}), data: null };
    } finally {
      busy = false;
      $("refresh").classList.remove("spin");
    }
    $("notice").hidden = !note;
    $("notice").textContent = note;
    if (!s.data) clearWeather();
    render(s);
  }

  function clearWeather() {
    for (const id of ["nowIcon", "nowWord", "hiLo", "rain48", "nextRain", "updated"]) $(id).textContent = "";
    $("nowTemp").textContent = "--°";
    $("chart48").textContent = "";
    $("week").textContent = "";
    $("weekTemp").textContent = "";
    $("chartTemp").textContent = "";
  }

  // ---- 장소 검색과 최근 장소 ----
  function openSearch() {
    $("search").hidden = false;
    renderRecent();
    $("q").focus();
  }
  function closeSearch() {
    $("search").hidden = true;
    $("results").textContent = "";
    $("searchMsg").hidden = true;
  }

  function placeItem(p, onPick, onDelete) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pick";
    const name = document.createElement("b");
    name.textContent = p.name;
    b.appendChild(name);
    if (p.sub) {
      const sub = document.createElement("span");
      sub.textContent = p.sub;
      b.appendChild(sub);
    }
    b.addEventListener("click", () => onPick(p));
    li.appendChild(b);
    if (onDelete) {
      const x = document.createElement("button");
      x.type = "button";
      x.className = "del";
      x.textContent = "✕";
      x.setAttribute("aria-label", p.name + " 최근 목록에서 지우기");
      x.addEventListener("click", () => onDelete(p));
      li.appendChild(x);
    }
    return li;
  }

  function renderRecent() {
    const list = get(RECENT, []);
    const ul = $("recent");
    ul.textContent = "";
    $("recentTitle").textContent = list.length ? "최근 조회한 장소" : "최근 조회한 장소 없음";
    for (const p of list) ul.appendChild(placeItem(p, choose, removeRecent));
  }

  function removeRecent(p) {
    put(RECENT, get(RECENT, []).filter(r => !(r.lat === p.lat && r.lon === p.lon)));
    renderRecent();
  }

  function choose(p) {
    const item = { lat: Math.round(p.lat * 1e4) / 1e4, lon: Math.round(p.lon * 1e4) / 1e4, name: p.name, sub: p.sub || "", cc: p.cc || "" };
    const list = get(RECENT, []).filter(r => !(Math.abs(r.lat - item.lat) < 1e-3 && Math.abs(r.lon - item.lon) < 1e-3));
    put(RECENT, [item, ...list].slice(0, 8));
    put(SEL, { mode: "place", lat: item.lat, lon: item.lon, name: item.name, cc: item.cc });
    closeSearch();
    refresh();
  }

  async function doSearch(q) {
    const msg = $("searchMsg"), ul = $("results");
    ul.textContent = "";
    msg.hidden = false;
    msg.textContent = "찾는 중…";
    try {
      const found = await searchPlaces(q);
      msg.textContent = found.length ? "검색 결과 " + found.length + "곳" : "검색 결과가 없어요. 다른 이름으로 찾아보세요.";
      for (const p of found) ul.appendChild(placeItem(p, choose));
    } catch {
      msg.textContent = "검색하지 못했어요. 잠시 후 다시 해 주세요.";
    }
  }

  $("searchForm").addEventListener("submit", e => {
    e.preventDefault();
    const q = $("q").value.trim();
    if (q) doSearch(q);
  });
  const backToGps = () => { put(SEL, { mode: "gps" }); closeSearch(); $("toGps").hidden = true; refresh(); };
  $("useGps").addEventListener("click", backToGps);
  $("toGps").addEventListener("click", backToGps);
  $("closeSearch").addEventListener("click", closeSearch);
  $("openSearch").addEventListener("click", () => ($("search").hidden ? openSearch() : closeSearch()));
  $("place").addEventListener("click", () => ($("search").hidden ? openSearch() : closeSearch()));
  $("refresh").addEventListener("click", () => refresh());
  for (const b of document.querySelectorAll(".seg button")) b.addEventListener("click", () => setView(b.dataset.set));
  setView(get(VIEW, "rain"));
  document.addEventListener("visibilitychange", () => {
    const s = get(KEY, null);
    if (document.visibilityState === "visible" && (!s || Date.now() - s.at > STALE)) refresh();
  });

  const cached = get(KEY, null);
  if (cached && cached.data) render(cached);
  refresh();

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
})();
