// 강수 날씨 PWA: 현재 위치(권한이 없으면 봉명동)로 Open-Meteo 예보를 보여 줌
(function () {
  "use strict";
  const DEFAULT = { lat: 36.355, lon: 127.344, place: "대전 유성구 봉명동" };
  const KEY = "wx-last";
  const STALE = 15 * 60 * 1000;
  const $ = id => document.getElementById(id);
  let busy = false;

  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } };
  const save = s => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };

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
      "&hourly=temperature_2m,weather_code,precipitation,precipitation_probability" +
      "&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_sum,precipitation_probability_max" +
      "&forecast_days=8&timezone=auto&timeformat=unixtime";
    const r = await fetch(url);
    if (!r.ok) throw new Error("weather " + r.status);
    const j = await r.json();
    if (!j.hourly || !j.daily || !j.current) throw new Error("weather shape");
    return j;
  }

  async function fetchPlace(lat, lon) {
    const url = "https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=16&accept-language=ko&lat=" +
      lat.toFixed(4) + "&lon=" + lon.toFixed(4);
    const r = await fetch(url);
    if (!r.ok) throw new Error("place " + r.status);
    const a = (await r.json()).address || {};
    const gu = a.borough || a.city_district || a.county || "";
    const dong = a.quarter || a.suburb || a.neighbourhood || a.village || a.hamlet || "";
    const name = [gu, dong].filter(Boolean).join(" ") || a.city || a.town || a.province || a.state;
    if (!name) throw new Error("place empty");
    return name;
  }

  const t = v => Math.round(v) + "°";
  const mm = v => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + "mm";
  const hhmm = ms => new Date(ms).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });

  function render(s) {
    $("placeName").textContent = s.place || "현재 위치";
    if (!s.data) return;
    const m = WX.buildModel(s.data, Date.now());
    $("nowIcon").textContent = WX.icon(m.now.code, m.now.isDay);
    $("nowTemp").textContent = t(m.now.temp);
    $("nowWord").textContent = WX.word(m.now.code);
    $("hiLo").textContent = "최고 " + t(m.today.max) + " · 최저 " + t(m.today.min);
    $("rain48").textContent = "48시간 강수 " + mm(m.total48);
    const n = m.nextRain;
    $("nextRain").textContent = "☔ " + (!n ? "일주일간 비 소식 없음"
      : n.now ? "지금부터 비 소식 (" + n.prob + "%)"
      : n.day + " " + n.hour + "시쯤 비 소식 (" + n.prob + "%)");
    renderChart(m.hours);
    renderWeek(m.days);
    $("updated").textContent = "업데이트 " + hhmm(s.at);
  }

  function renderChart(hours) {
    const W = 600, H = 170, top = 10, base = 140, left = 4, right = 4;
    const n = hours.length || 1, step = (W - left - right) / n, bw = Math.max(2, step - 3);
    const maxRain = Math.max(2, Math.ceil(Math.max(0, ...hours.map(h => h.rain || 0))));
    const y = v => base - (v / maxRain) * (base - top);
    const yp = p => base - (p / 100) * (base - top);
    let s = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="48시간 강수량과 강수확률">';
    s += '<line class="grid" x1="0" x2="' + W + '" y1="' + base + '" y2="' + base + '"/>';
    s += '<text class="axis" x="' + (W - 2) + '" y="' + (top + 10) + '" text-anchor="end">' + maxRain + "mm</text>";
    const pts = [];
    hours.forEach((h, i) => {
      const x = left + i * step;
      if (h.rain > 0) s += '<rect class="bar" x="' + (x + 1.5).toFixed(1) + '" y="' + y(h.rain).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (base - y(h.rain)).toFixed(1) + '" rx="1.5"/>';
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
        td.className = "cell lv" + Math.max(1, WX.level(b.prob)) + (b.past ? " past" : "") + (b.current ? " now" : "");
        td.textContent = b.prob == null || b.past ? "" : b.prob;
        td.setAttribute("aria-label", d.name + " " + b.hour + "시부터 3시간 강수확률 " + (b.prob == null ? "정보 없음" : b.prob + "%") + (b.rain > 0 ? ", " + mm(b.rain) : ""));
        td.title = b.hour + "~" + (b.hour + 3) + "시" + (b.rain > 0 ? " · " + mm(b.rain) : "");
      }
      const sum = row.insertCell();
      sum.className = "sum";
      const bold = document.createElement("b");
      bold.textContent = d.sum > 0 ? mm(d.sum) : "0mm";
      sum.appendChild(bold);
      sum.append(t(d.max) + "/" + t(d.min));
    }
  }

  async function refresh(relocate) {
    if (busy) return;
    busy = true;
    $("refresh").classList.add("spin");
    const notice = $("notice");
    const last = load();
    let s = last ? { ...last } : { ...DEFAULT };
    let note = "";
    try {
      if (relocate !== false) {
        const pos = await locate();
        if (pos.error) {
          if (!last) note = "위치 권한이 없어 대전 유성구 봉명동 기준으로 보여 드려요.";
          else note = "위치를 찾지 못해 마지막 위치 기준으로 보여 드려요.";
        } else {
          const moved = !last || Math.abs(pos.lat - last.lat) > 0.005 || Math.abs(pos.lon - last.lon) > 0.005;
          s.lat = pos.lat; s.lon = pos.lon;
          if (moved) s.place = "현재 위치";
        }
      }
      s.data = await fetchWeather(s.lat, s.lon);
      s.at = Date.now();
      if (!s.place || s.place === "현재 위치") {
        try { s.place = await fetchPlace(s.lat, s.lon); } catch { s.place = "현재 위치"; }
      }
      save(s);
    } catch (e) {
      note = "날씨를 불러오지 못했어요. 잠시 후 새로 고침을 눌러 주세요." + (last ? " 지금은 " + hhmm(last.at) + " 기준이에요." : "");
      s = last || s;
    } finally {
      busy = false;
      $("refresh").classList.remove("spin");
    }
    notice.hidden = !note;
    notice.textContent = note;
    render(s);
  }

  $("refresh").addEventListener("click", () => refresh(true));
  $("place").addEventListener("click", () => refresh(true));
  document.addEventListener("visibilitychange", () => {
    const s = load();
    if (document.visibilityState === "visible" && (!s || Date.now() - s.at > STALE)) refresh(true);
  });

  const cached = load();
  if (cached) render(cached);
  refresh(true);

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
})();
