// 날씨 데이터 계산 (화면과 분리된 순수 함수)
(function (root) {
  const HOUR = 3600000;
  const DAYS = ["일", "월", "화", "수", "목", "금", "토"];

  function word(c) {
    if (c === 0) return "맑음";
    if (c === 1) return "대체로 맑음";
    if (c === 2) return "구름 조금";
    if (c === 3) return "흐림";
    if (c <= 48) return "안개";
    if ([56, 57, 66, 67].includes(c)) return "어는 비";
    if (c <= 57) return "이슬비";
    if (c <= 65) return "비";
    if (c <= 77) return "눈";
    if (c <= 82) return "소나기";
    if (c <= 86) return "눈 소나기";
    return "뇌우";
  }

  function icon(c, isDay) {
    if (c <= 1) return isDay ? "☀️" : "🌙";
    if (c === 2) return isDay ? "⛅" : "☁️";
    if (c === 3) return "☁️";
    if (c <= 48) return "🌫️";
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return "🌨️";
    if (c >= 95) return "⛈️";
    return "🌧️";
  }

  // 1~4단계: 20 미만, 20~39, 40~59, 60 이상
  function level(p) {
    if (p == null) return 0;
    return p >= 60 ? 4 : p >= 40 ? 3 : p >= 20 ? 2 : 1;
  }

  // 비 세기(시간당 최대 강수량, 기상청 용어): 0 없음, 1 약한 비 3mm 미만, 2 비 3~15, 3 강한 비 15~30, 4 매우 강한 비 30 이상
  function rainLevel(mm1h) {
    if (!(mm1h > 0)) return 0;
    return mm1h >= 30 ? 4 : mm1h >= 15 ? 3 : mm1h >= 3 ? 2 : 1;
  }

  // 하늘: 구름 양 평균 60% 미만이면 맑음(기상청 맑음·구름조금), 이상이면 흐림(구름많음·흐림)
  function cloudOf(h) {
    if (h.cloud != null) return h.cloud;
    const c = h.code;
    if (c == null) return null;
    return c <= 1 ? 10 : c === 2 ? 50 : 100;
  }
  function skyOf(list) {
    const v = list.map(cloudOf).filter(x => x != null);
    if (!v.length) return null;
    return v.reduce((a, x) => a + x, 0) / v.length < 60 ? "clear" : "cloudy";
  }

  function avgTemp(list) {
    const v = list.map(h => h.temp).filter(x => x != null && isFinite(x));
    return v.length ? v.reduce((a, x) => a + x, 0) / v.length : null;
  }
  // 기온 색 단계 1~10: -10 이하, 5도 간격, 30 이상
  function tempLevel(c) {
    if (c == null) return 0;
    const edges = [-10, -5, 0, 5, 10, 15, 20, 25, 30];
    let k = 1;
    while (k <= edges.length && c > edges[k - 1]) k++;
    return k;
  }

  function buildModel(j, nowMs) {
    const off = (j.utc_offset_seconds || 0) * 1000;
    const local = ms => new Date(ms + off); // getUTC* 로 현지 시각을 읽음
    const H = j.hourly;
    // Open-Meteo의 강수량·강수확률은 "직전 1시간" 값이므로 한 칸 당겨서 그 시각부터의 1시간 값으로 씀
    const hours = H.time.map((s, i) => ({
      ms: s * 1000,
      temp: H.temperature_2m[i],
      code: H.weather_code[i],
      cloud: H.cloud_cover ? H.cloud_cover[i] ?? null : null,
      rain: H.precipitation[i + 1] ?? null,
      // 기상청 "1mm 미만"을 0.5mm로 잡은 시간
      under1: !!(H.rain_under1 && H.rain_under1[i + 1]),
      prob: H.precipitation_probability[i + 1] ?? null,
    }));
    let nowIdx = hours.findIndex(h => h.ms > nowMs) - 1;
    if (nowIdx < 0) nowIdx = 0;
    const next48 = hours.slice(nowIdx, nowIdx + 48);
    const total48 = Math.round(next48.reduce((a, h) => a + (h.rain || 0), 0) * 10) / 10;
    const approx48 = next48.some(h => h.under1 && h.rain > 0);

    const D = j.daily;
    const days = D.time.slice(0, 7).map((s, i) => {
      const start = s * 1000;
      const blocks = [];
      for (let b = 0; b < 8; b++) {
        const from = start + b * 3 * HOUR, to = from + 3 * HOUR;
        const inBlock = hours.filter(h => h.ms >= from && h.ms < to && h.prob != null);
        blocks.push({
          hour: b * 3,
          prob: inBlock.length ? Math.max(...inBlock.map(h => h.prob)) : null,
          rain: Math.round(inBlock.reduce((a, h) => a + (h.rain || 0), 0) * 10) / 10,
          approx: inBlock.some(h => h.under1 && h.rain > 0),
          temp: avgTemp(hours.filter(h => h.ms >= from && h.ms < to)),
          max1h: inBlock.reduce((a, h) => Math.max(a, h.rain || 0), 0),
          sky: skyOf(hours.filter(h => h.ms >= from && h.ms < to)),
          past: to <= nowMs,
          current: from <= nowMs && nowMs < to,
        });
      }
      const d = local(start);
      return {
        ms: start,
        name: i === 0 ? "오늘" : i === 1 ? "내일" : DAYS[d.getUTCDay()],
        date: (d.getUTCMonth() + 1) + "/" + d.getUTCDate(),
        weekend: d.getUTCDay() === 0 || d.getUTCDay() === 6,
        max: D.temperature_2m_max[i],
        min: D.temperature_2m_min[i],
        code: D.weather_code[i],
        sum: Math.round(blocks.reduce((a, b) => a + b.rain, 0) * 10) / 10,
        approx: blocks.some(b => b.approx),
        pmax: D.precipitation_probability_max[i],
        blocks,
      };
    });

    // 다음 비: 지금 이후 강수확률 50% 이상인 첫 시각
    let nextRain = null;
    for (let i = nowIdx; i < hours.length && hours[i].ms < nowMs + 7 * 24 * HOUR; i++) {
      if ((hours[i].prob ?? 0) >= 50) {
        const d = local(hours[i].ms);
        const di = days.findIndex(x => hours[i].ms >= x.ms && hours[i].ms < x.ms + 24 * HOUR);
        nextRain = { ms: hours[i].ms, day: di >= 0 ? days[di].name : DAYS[d.getUTCDay()], hour: d.getUTCHours(), prob: hours[i].prob, now: i === nowIdx };
        break;
      }
    }

    return {
      now: { temp: j.current.temperature_2m, code: j.current.weather_code, isDay: !!j.current.is_day },
      today: days[0],
      days,
      hours: next48.map(h => ({ ...h, hour: local(h.ms).getUTCHours() })),
      total48,
      approx48,
      nextRain,
    };
  }

  // 기상청 단기예보(중계 서버 응답)를 Open-Meteo 자료에 덮어씀: 그 시각부터 1시간의 강수확률과 강수량
  // kma.items: [{ t: ms, pop, pcp }] — pcp가 null(약한 비 같은 말)이면 Open-Meteo 강수량을 그대로 둠
  // 3시간 간격 구간은 같은 값을 3시간에 나눠 씀(확률은 그대로, 강수량은 그 시각 값 그대로)
  function mergeKma(j, kma) {
    if (!kma || !Array.isArray(kma.items) || !kma.items.length) return j;
    const H = j.hourly;
    const pr = H.precipitation.slice(), pp = H.precipitation_probability.slice(), u1 = pr.map(() => false);
    const idx = new Map(H.time.map((s, i) => [s * 1000, i]));
    const items = kma.items.filter(x => x && isFinite(x.t)).sort((a, b) => a.t - b.t);
    let until = null;
    items.forEach((x, n) => {
      const gap = n + 1 < items.length ? Math.min(3, Math.round((items[n + 1].t - x.t) / HOUR)) : 1;
      for (let g = 0; g < Math.max(1, gap); g++) {
        const i = idx.get(x.t + g * HOUR);
        if (i == null || i + 1 >= pp.length) continue;
        if (x.pop != null && isFinite(x.pop)) pp[i + 1] = x.pop;
        if (x.pcp != null && isFinite(x.pcp)) {
          pr[i + 1] = gap > 1 ? x.pcp / gap : x.pcp;
          u1[i + 1] = x.pcp === 0.5; // 중계 서버가 "1mm 미만"을 0.5로 보냄
        }
        until = x.t + (g + 1) * HOUR;
      }
    });
    if (until == null) return j;
    return { ...j, hourly: { ...H, precipitation: pr, precipitation_probability: pp, rain_under1: u1 }, kmaUntil: until, kmaBase: kma.base };
  }

  const api = { word, icon, level, rainLevel, tempLevel, buildModel, mergeKma };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.WX = api;
})(this);
