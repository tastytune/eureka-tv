'use strict';
/*
 * Eureka — app de divulgación científica para Google TV.
 * Lee content.json, descarga los últimos vídeos de cada canal (RSS público de YouTube)
 * y los episodios de cada podcast (feed RSS localizado vía iTunes Search), y los muestra
 * en filas navegables con el mando.
 */

const HOUR = 3600e3, DAY = 24 * HOUR;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DEMO = new URLSearchParams(location.search).has('demo');

/* ---------------- Caché (localStorage) ---------------- */
const store = {
  get(k) { try { const r = localStorage.getItem('eureka:' + k); return r ? JSON.parse(r) : null; } catch { return null; } },
  set(k, v) { try { localStorage.setItem('eureka:' + k, JSON.stringify({ t: Date.now(), v })); } catch { /* lleno */ } },
};
/* ---------------- Seguir viendo (historial local) ---------------- */
const keyOf = (it) => it.id || it.audio;
function getHistory() { return (store.get('historial')?.v || []).filter((h) => Date.now() - h.t < 60 * DAY); }
function addHistory(item) {
  const h = getHistory().filter((x) => keyOf(x.item) !== keyOf(item));
  h.unshift({ t: Date.now(), item });
  store.set('historial', h.slice(0, 30));
}
function removeHistory(key) { store.set('historial', getHistory().filter((x) => keyOf(x.item) !== key)); }
const historyItems = () => getHistory().map((h) => h.item).slice(0, 20);

const inflight = new Map();
/** Devuelve el valor en caché si es reciente; si no, lo carga. Si la carga falla, usa la copia antigua. */
function cached(key, ttl, loader) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.v);
  if (inflight.has(key)) return inflight.get(key);
  const p = loader()
    .then((v) => { store.set(key, v); return v; })
    .catch((err) => { if (hit) return hit.v; throw err; })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/* ---------------- Red: puente nativo (sin CORS) o fetch normal ---------------- */
const pending = new Map();
let seq = 0;
window.__nativeResolve = (id, ok, status, b64) => {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  if (!ok) return p.reject(new Error('HTTP ' + status));
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  p.resolve(new TextDecoder('utf-8').decode(bytes));
};
/**
 * Limita cuántas descargas van a la vez. Con 140 canales no se pueden lanzar todas de golpe:
 * la parte nativa tiene 6 hilos y el resto esperaba en cola hasta caducar.
 * El tiempo límite empieza a contar cuando la petición sale de verdad, no cuando se encola.
 */
function makeLimiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}
const netLimit = makeLimiter(4); // RSS, búsquedas, podcasts
const durLimit = makeLimiter(2); // páginas pesadas de duraciones (en segundo plano)

function nativeCall(method, url, headers, ms) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    window.EurekaNative[method](id, url, JSON.stringify(headers));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout')); } }, ms);
  });
}

function httpGet(url, headers = {}) {
  if (window.EurekaNative) return netLimit(() => nativeCall('fetch', url, headers, 30000));
  return netLimit(() => fetch(url).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }));
}
const parseXml = (xml) => new DOMParser().parseFromString(xml, 'application/xml');

/* ---------------- YouTube ---------------- */
const YT_HEADERS = {
  // Evita la página de consentimiento de cookies de la UE.
  'Cookie': 'SOCS=CAI; CONSENT=YES+1',
  'Accept-Language': 'es-ES,es;q=0.9',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
};
const NS = {
  atom: 'http://www.w3.org/2005/Atom',
  yt: 'http://www.youtube.com/xml/schemas/2015',
  itunes: 'http://www.itunes.com/dtds/podcast-1.0.dtd',
};

function channelId(canal) {
  if (canal.id) return Promise.resolve(canal.id);
  // Sin url ni id: se busca el canal por nombre en YouTube (primer resultado de tipo canal)
  if (!canal.url) {
    const q = canal.buscar || canal.nombre;
    return cached('cidq:' + q, 60 * DAY, async () => {
      const html = await httpGet('https://www.youtube.com/results?sp=EgIQAg%253D%253D&search_query=' + encodeURIComponent(q), YT_HEADERS);
      const m = html.match(/"channelRenderer":\{"channelId":"(UC[\w-]{22})"/) || html.match(/"channelId":"(UC[\w-]{22})"/);
      if (!m) throw new Error('Canal no encontrado: ' + q);
      return m[1];
    });
  }
  return cached('cid:' + canal.url, 60 * DAY, async () => {
    const html = await httpGet(canal.url, YT_HEADERS);
    const m = html.match(/feeds\/videos\.xml\?channel_id=(UC[\w-]{22})/)
      || html.match(/"externalId":"(UC[\w-]{22})"/)
      || html.match(/<meta itemprop="identifier" content="(UC[\w-]{22})"/)
      || html.match(/"channelId":"(UC[\w-]{22})"/);
    if (!m) throw new Error('No encuentro el ID del canal ' + canal.nombre);
    return m[1];
  });
}

/**
 * Duraciones de los últimos vídeos de un canal, leídas de su pestaña "Vídeos".
 * Esa pestaña no incluye Shorts, así que también sirve para filtrarlos.
 * Devuelve { videoId: "10:43" } o {} si no se pudo leer.
 */
async function channelDurations(id, url = `https://www.youtube.com/channel/${id}/videos`) {
  // En la tele lo extrae el código nativo (la página pesa 1-2 MB); en el navegador, aquí mismo.
  if (window.EurekaNative?.fetchYtDurations) {
    return durLimit(() => nativeCall('fetchYtDurations', url, YT_HEADERS, 45000)).then((txt) => JSON.parse(txt || '{}'));
  }
  const html = await httpGet(url, YT_HEADERS);
  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) return {};
  const out = {};
  const isDur = (t) => /^\d+(:\d\d)+$/.test(t || '');
  (function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (o.lockupViewModel) { // formato actual
      const l = o.lockupViewModel;
      let dur = null;
      (function find(x) {
        if (dur || !x || typeof x !== 'object') return;
        if (x.thumbnailBadgeViewModel && isDur(x.thumbnailBadgeViewModel.text)) { dur = x.thumbnailBadgeViewModel.text; return; }
        for (const k in x) find(x[k]);
      })(l);
      if (l.contentId) out[l.contentId] = dur || '';
      return;
    }
    if (o.videoId && o.lengthText) { out[o.videoId] = o.lengthText.simpleText || ''; return; } // formato antiguo
    for (const k in o) walk(o[k]);
  })(JSON.parse(m[1]));
  return out;
}

const MEDIA_NS = 'http://search.yahoo.com/mrss/';

/** Lista de reproducción (curso, serie): se respeta su orden y no se filtran Shorts. */
async function playlistVideos(canal) {
  const pl = canal.playlist;
  return cached('pl:' + pl, 12 * HOUR, async () => {
    const doc = parseXml(await httpGet('https://www.youtube.com/feeds/videos.xml?playlist_id=' + pl));
    const videos = [...doc.getElementsByTagNameNS(NS.atom, 'entry')].map((e, i) => {
      const vid = e.getElementsByTagNameNS(NS.yt, 'videoId')[0]?.textContent;
      return {
        tipo: 'video', id: vid, pos: i,
        titulo: e.getElementsByTagNameNS(NS.atom, 'title')[0]?.textContent || '',
        fecha: e.getElementsByTagNameNS(NS.atom, 'published')[0]?.textContent,
        vistas: +(e.getElementsByTagNameNS(MEDIA_NS, 'statistics')[0]?.getAttribute('views') || 0),
        fuente: canal.nombre,
        img: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
      };
    }).filter((v) => v.id);
    let durs = {};
    try { durs = await channelDurations(null, 'https://www.youtube.com/playlist?list=' + pl); } catch (e) { /* sin duraciones */ }
    return videos.map((v) => ({ ...v, duracion: durs[v.id] || '' }));
  });
}

/** Aplica duraciones y quita Shorts (lo que no está en la pestaña Vídeos, salvo lo muy reciente). */
function applyDurations(videos, durs) {
  if (!durs || !Object.keys(durs).length) return videos;
  const fresh = Date.now() - 12 * HOUR;
  return videos.filter((v) => v.id in durs || Date.parse(v.fecha) > fresh)
    .map((v) => ({ ...v, duracion: durs[v.id] || '' }));
}

const durRequested = new Set();
/** Pide las duraciones de un canal en segundo plano y, al llegar, actualiza las tarjetas ya pintadas. */
function refreshDurations(id) {
  if (durRequested.has(id)) return;
  durRequested.add(id);
  channelDurations(id).then((durs) => {
    if (!Object.keys(durs).length) return;
    store.set('dur:' + id, durs);
    patchDurations(durs);
  }).catch((e) => console.warn('Duraciones', id, e));
}

async function youtubeVideos(canal) {
  if (canal.playlist) return playlistVideos(canal);
  const id = await channelId(canal);
  const videos = await cached('rss:' + id, 3 * HOUR, async () => {
    const doc = parseXml(await httpGet('https://www.youtube.com/feeds/videos.xml?channel_id=' + id));
    return [...doc.getElementsByTagNameNS(NS.atom, 'entry')].map((e) => {
      const vid = e.getElementsByTagNameNS(NS.yt, 'videoId')[0]?.textContent;
      return {
        tipo: 'video',
        id: vid,
        titulo: e.getElementsByTagNameNS(NS.atom, 'title')[0]?.textContent || '',
        fecha: e.getElementsByTagNameNS(NS.atom, 'published')[0]?.textContent,
        vistas: +(e.getElementsByTagNameNS(MEDIA_NS, 'statistics')[0]?.getAttribute('views') || 0),
        fuente: canal.nombre,
        img: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
      };
    }).filter((v) => v.id && !/#shorts?\b/i.test(v.titulo));
  });
  const hit = store.get('dur:' + id);
  if (!hit || Date.now() - hit.t > 12 * HOUR) refreshDurations(id);
  return applyDurations(videos, hit?.v);
}

/** Tendencia: visualizaciones por hora, con penalización por antigüedad (estilo Hacker News). */
function trendScore(v) {
  const hours = Math.max(0, (Date.now() - (Date.parse(v.fecha) || 0)) / HOUR);
  return (v.vistas || 0) / Math.pow(hours + 2, 1.5);
}
const byTrend = (a, b) => trendScore(b) - trendScore(a);
const fmtViews = (n) => n ? new Intl.NumberFormat('es', { notation: 'compact', maximumFractionDigits: 1 }).format(n) + ' visualizaciones' : '';

/* ---------------- Podcasts ---------------- */
const stripHtml = (s) => (new DOMParser().parseFromString(s || '', 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();
const childText = (el, tag) => el.getElementsByTagName(tag)[0]?.textContent || '';

async function podcastEpisodes(sec) {
  const info = await cached('pod:' + (sec.feed || sec.buscar), 30 * DAY, async () => {
    if (sec.feed) return { feed: sec.feed };
    const url = 'https://itunes.apple.com/search?media=podcast&country=ES&limit=1&term=' + encodeURIComponent(sec.buscar);
    const r = JSON.parse(await httpGet(url)).results?.[0];
    if (!r?.feedUrl) throw new Error('Podcast no encontrado: ' + sec.buscar);
    return { feed: r.feedUrl, img: r.artworkUrl600, nombre: r.collectionName };
  });
  const nombre = sec.nombre || info.nombre || sec.titulo;
  return cached('ep:' + info.feed, 3 * HOUR, async () => {
    const doc = parseXml(await httpGet(info.feed));
    const chanImg = doc.getElementsByTagNameNS(NS.itunes, 'image')[0]?.getAttribute('href') || info.img || '';
    return [...doc.getElementsByTagName('item')].slice(0, 20).map((it) => ({
      tipo: 'audio',
      titulo: childText(it, 'title'),
      fecha: childText(it, 'pubDate'),
      audio: it.getElementsByTagName('enclosure')[0]?.getAttribute('url'),
      img: it.getElementsByTagNameNS(NS.itunes, 'image')[0]?.getAttribute('href') || chanImg,
      duracion: it.getElementsByTagNameNS(NS.itunes, 'duration')[0]?.textContent || '',
      descripcion: stripHtml(childText(it, 'description')).slice(0, 400),
      fuente: nombre,
    })).filter((e) => e.audio);
  });
}

/* ---------------- Formatos ---------------- */
const byDate = (a, b) => (Date.parse(b.fecha) || 0) - (Date.parse(a.fecha) || 0);
const rtf = new Intl.RelativeTimeFormat('es', { numeric: 'auto' });
function relDate(s) {
  const t = Date.parse(s);
  if (isNaN(t)) return '';
  const diff = t - Date.now();
  if (diff > 0) return diff < DAY ? rtf.format(Math.round(diff / HOUR), 'hour') : rtf.format(Math.round(diff / DAY), 'day');
  if (diff > -DAY) return rtf.format(Math.round(diff / HOUR), 'hour');
  if (diff > -30 * DAY) return rtf.format(Math.round(diff / DAY), 'day');
  if (diff > -365 * DAY) return rtf.format(Math.round(diff / (30 * DAY)), 'month');
  return rtf.format(Math.round(diff / (365 * DAY)), 'year');
}
function toSecs(d) {
  if (!d) return 0;
  if (/^\d+$/.test(d)) return +d;
  return d.split(':').reduce((acc, p) => acc * 60 + (+p || 0), 0);
}
function fmtDur(d) {
  const s = toSecs(d);
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}
function clock(s) {
  if (!isFinite(s)) return '–:––';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/* ---------------- Interfaz ---------------- */
const ui = { rows: [], row: 0, cols: [], player: false, userMoved: false, settled: 0 };

function createRow(sec) {
  const el = document.createElement('section');
  el.className = 'row';
  el.innerHTML = `<h2>${esc(sec.titulo)}</h2><div class="track"></div>`;
  const track = el.querySelector('.track');
  const shape = sec.tipo === 'podcast' ? 'square' : 'wide';
  track.innerHTML = Array.from({ length: 7 }, () => `<div class="card skeleton ${shape}"><div class="thumb"></div><div class="label"></div></div>`).join('');
  $('#rows').appendChild(el);
  return { sec, el, track, items: [] };
}

/** Cuando llegan duraciones nuevas, rellena las pastillas de las tarjetas que ya están en pantalla. */
function patchDurations(durs) {
  let changed = false;
  for (const r of ui.rows) {
    r.items.forEach((it, i) => {
      if (it.tipo === 'video' && durs[it.id] && it.duracion !== durs[it.id]) {
        it.duracion = durs[it.id];
        const old = r.track.children[i];
        if (old) { const neu = cardEl(it); if (old.classList.contains('focused')) neu.classList.add('focused'); r.track.replaceChild(neu, old); }
        changed = true;
      }
    });
  }
  if (changed) { const it = currentItem(); if (it) updateHero(it); }
}

/* ---------------- Calendario del cielo (in-the-sky.org, para Madrid) ---------------- */
const SKY_NAMES = {
  'Mercury': 'Mercurio', 'Venus': 'Venus', 'Mars': 'Marte', 'Jupiter': 'Júpiter', 'Saturn': 'Saturno',
  'Uranus': 'Urano', 'Neptune': 'Neptuno', 'The Moon': 'La Luna', 'Moon': 'Luna', 'The Sun': 'El Sol',
  'The Orion Nebula': 'La nebulosa de Orión', 'The Large Magellanic Cloud': 'La Gran Nube de Magallanes',
  'The Small Magellanic Cloud': 'La Pequeña Nube de Magallanes', 'The Pleiades': 'Las Pléyades',
  'The Andromeda Galaxy': 'La galaxia de Andrómeda', 'The Running Man cluster': 'El cúmulo del Hombre que Corre',
  'The Beehive Cluster': 'El cúmulo del Pesebre',
};
const SHOWERS = {
  'Geminid': 'Gemínidas', 'Quadrantid': 'Cuadrántidas', 'Perseid': 'Perseidas', 'Lyrid': 'Líridas',
  'Orionid': 'Oriónidas', 'Leonid': 'Leónidas', 'Ursid': 'Úrsidas', 'Draconid': 'Dracónidas',
  'Eta Aquariid': 'Eta Acuáridas', 'Southern Taurid': 'Táuridas del Sur', 'Northern Taurid': 'Táuridas del Norte',
  'Comae Berenicid': 'Coma Berenícidas', 'Delta Aquariid': 'Delta Acuáridas', 'Alpha Capricornid': 'Alfa Capricórnidas',
};
const nm = (x) => SKY_NAMES[x] || x;
function skyEs(t) {
  let m;
  if ((m = t.match(/^(.+) meteor shower \d{4}$/))) return { t: `Lluvia de estrellas: ${SHOWERS[m[1]] || m[1]}`, i: '☄️' };
  if ((m = t.match(/^Close approach of the Moon and (.+)$/))) return { t: `La Luna pasa cerca de ${nm(m[1])}`, i: '🌙' };
  if ((m = t.match(/^Close approach of (.+) and (.+)$/))) return { t: `${nm(m[1])} y ${nm(m[2])} se acercan en el cielo`, i: '🪐' };
  if ((m = t.match(/^(?:Moon at )?(Full Moon|New Moon|First Quarter|Last Quarter)$/))) {
    return { t: { 'Full Moon': 'Luna llena', 'New Moon': 'Luna nueva', 'First Quarter': 'Luna en cuarto creciente', 'Last Quarter': 'Luna en cuarto menguante' }[m[1]], i: '🌙' };
  }
  if ((m = t.match(/^The Moon at (apogee|perigee)$/))) return { t: `La Luna en su ${m[1] === 'apogee' ? 'apogeo (más lejos)' : 'perigeo (más cerca)'}`, i: '🌙' };
  if ((m = t.match(/^(.+) enters retrograde motion$/))) return { t: `${nm(m[1])} empieza su movimiento retrógrado`, i: '🪐' };
  if ((m = t.match(/^(.+) ends retrograde motion$/))) return { t: `${nm(m[1])} termina su movimiento retrógrado`, i: '🪐' };
  if ((m = t.match(/^(.+) at opposition$/))) return { t: `${nm(m[1])} en oposición: mejor momento para verlo`, i: '🪐' };
  if ((m = t.match(/^(.+) at (?:solar )?conjunction$/))) return { t: `${nm(m[1])} en conjunción con el Sol`, i: '🪐' };
  if ((m = t.match(/^(.+) at greatest elongation (east|west)$/i))) return { t: `${nm(m[1])} en su máxima elongación`, i: '🪐' };
  if ((m = t.match(/^(.+) at highest altitude in (morning|evening) sky$/))) return { t: `${nm(m[1])}, a su mayor altura en el cielo del ${m[2] === 'morning' ? 'amanecer' : 'atardecer'}`, i: '🪐' };
  if ((m = t.match(/^(.+) is well placed$/))) return { t: `${nm(m[1])}: buen momento para observarla`, i: '✨' };
  if (/eclipse/i.test(t)) return { t: t.replace(/Total/i, 'Total').replace(/lunar eclipse/i, 'Eclipse de Luna').replace(/solar eclipse/i, 'Eclipse de Sol'), i: '🌑' };
  if (/solstice/i.test(t)) return { t: 'Solsticio', i: '☀️' };
  if (/equinox/i.test(t)) return { t: 'Equinoccio', i: '☀️' };
  return { t, i: '🔭' };
}
async function skyCalendar() {
  const url = 'https://in-the-sky.org/rss.php?feed=DFAN&latitude=40.4165&longitude=-3.70256&timezone=Europe/Madrid';
  const items = await cached('sky', 6 * HOUR, async () => {
    const doc = parseXml(await httpGet(url));
    return [...doc.getElementsByTagName('item')].map((it) => {
      const raw = childText(it, 'title').replace(/^.*?\):\s*/, '');
      const es = skyEs(raw);
      return {
        tipo: 'evento', id: childText(it, 'guid'), titulo: es.t, icono: es.i, original: raw,
        fecha: childText(it, 'pubDate'), fuente: 'Calendario del cielo · Madrid',
        descripcion: stripHtml(childText(it, 'description')),
      };
    });
  });
  // Desde ayer en adelante, en orden cronológico
  return items.filter((e) => Date.parse(e.fecha) > Date.now() - DAY).sort((a, b) => Date.parse(a.fecha) - Date.parse(b.fecha));
}
const fmtSkyDate = (s) => new Date(s).toLocaleString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });

function cardEl(item) {
  if (item.tipo === 'evento') {
    const c = document.createElement('div');
    c.className = 'card wide';
    const d = new Date(item.fecha);
    const day = d.toLocaleDateString('es-ES', { day: 'numeric', timeZone: 'Europe/Madrid' });
    const mon = d.toLocaleDateString('es-ES', { month: 'short', timeZone: 'Europe/Madrid' }).replace('.', '');
    const wd = d.toLocaleDateString('es-ES', { weekday: 'short', timeZone: 'Europe/Madrid' }).replace('.', '');
    c.innerHTML = `<div class="thumb ev"><span class="ev-icon">${item.icono}</span><span class="ev-date"><b>${day}</b>${esc(mon)} · ${esc(wd)}</span></div><div class="label">${esc(item.titulo)}</div>`;
    return c;
  }
  const c = document.createElement('div');
  c.className = 'card ' + (item.tipo === 'audio' ? 'square' : 'wide');
  const dur = item.tipo === 'video' ? (item.duracion || '') : (toSecs(item.duracion) ? clock(toSecs(item.duracion)) : '');
  const pills = (item.tipo === 'video' ? `<span class="pill pill-canal">${esc(item.fuente)}</span>` : '')
    + (dur ? `<span class="pill pill-dur">${esc(dur)}</span>` : '');
  let progress = '';
  if (item.tipo === 'audio') {
    const pos = store.get('pos:' + item.audio)?.v || 0, total = toSecs(item.duracion);
    if (pos > 30 && total) progress = `<div class="mini-progress"><i style="width:${Math.min(100, pos / total * 100)}%"></i></div>`;
  }
  c.innerHTML = `<div class="thumb"><img alt="" loading="lazy">${pills}${progress}</div><div class="label">${esc(item.titulo)}</div>`;
  const img = c.querySelector('img');
  img.onerror = () => { img.remove(); c.querySelector('.thumb').insertAdjacentHTML('afterbegin', `<div class="fallback">${esc(item.fuente)}</div>`); };
  if (item.img) img.src = item.img; else img.onerror();
  return c;
}

function fillRow(i, items, initial = true) {
  const r = ui.rows[i];
  r.items = items;
  r.track.innerHTML = '';
  items.forEach((it) => r.track.appendChild(cardEl(it)));
  r.el.classList.toggle('empty', items.length === 0);
  if (!ui.userMoved) ui.row = firstRow();
  applyFocus();
  if (initial && ++ui.settled === ui.rows.length && ui.rows.every((x) => !x.items.length)) {
    $('#heroTitle').textContent = 'No se pudo cargar nada';
    showMsg('Revisa la conexión a internet de la tele y vuelve a abrir la app.', 0);
  }
}

/** Vuelve a pintar la fila "Seguir viendo" (al volver de YouTube o cerrar el reproductor). */
function refreshHistory() {
  const i = ui.rows.findIndex((r) => r.sec.tipo === 'historial');
  if (i < 0) return;
  fillRow(i, historyItems(), false);
}
window.eurekaResume = refreshHistory;

const firstRow = () => Math.max(0, ui.rows.findIndex((r) => r.items.length));
const currentItem = () => ui.rows[ui.row]?.items[ui.cols[ui.row] || 0];

function applyFocus() {
  document.querySelectorAll('.card.focused').forEach((e) => e.classList.remove('focused'));
  if (ui.headerFocus || searchInputFocused()) return;
  const r = ui.rows[ui.row];
  if (!r || !r.items.length) return;
  const col = Math.min(ui.cols[ui.row] || 0, r.items.length - 1);
  ui.cols[ui.row] = col;
  const card = r.track.children[col];
  card.classList.add('focused');
  r.track.style.transform = `translateX(${-Math.max(0, card.offsetLeft)}px)`;
  $('#rows').style.transform = `translateY(${-r.el.offsetTop}px)`;
  updateHero(r.items[col]);
}

function moveRow(d) {
  let i = ui.row;
  do { i += d; } while (i >= 0 && i < ui.rows.length && !ui.rows[i].items.length);
  if (i >= 0 && i < ui.rows.length) { ui.row = i; applyFocus(); }
  else if (i < 0) focusHeader();
}
function moveCol(d) {
  const r = ui.rows[ui.row];
  if (!r) return;
  const c = (ui.cols[ui.row] || 0) + d;
  if (c < 0 || c >= r.items.length) return;
  ui.cols[ui.row] = c;
  applyFocus();
}

let heroTimer;
function updateHero(item) {
  clearTimeout(heroTimer);
  heroTimer = setTimeout(() => {
    $('#heroSource').textContent = (item.tipo === 'evento' ? item.icono + '  ' : item.tipo === 'audio' ? '🎧  ' : '▶  ') + item.fuente;
    $('#heroTitle').textContent = item.titulo;
    if (item.tipo === 'evento') {
      $('#heroMeta').textContent = `${fmtSkyDate(item.fecha)}  ·  ${relDate(item.fecha)}`;
      $('#heroDesc').textContent = item.descripcion || '';
      $('#heroImg').style.backgroundImage = 'none';
      return;
    }
    $('#heroMeta').textContent = [item.fechaTxt || relDate(item.fecha), fmtDur(item.duracion), fmtViews(item.vistas) || item.vistasTxt,
      item.tipo === 'video' ? 'OK para ver en YouTube' : 'OK para escuchar'].filter(Boolean).join('  ·  ');
    $('#heroDesc').textContent = item.descripcion || '';
    $('#heroImg').style.backgroundImage = item.img ? `url("${item.img}")` : 'none';
  }, 90);
}

let msgTimer;
function showMsg(text, ms = 3000) {
  const m = $('#msg');
  m.textContent = text;
  m.classList.remove('hidden');
  clearTimeout(msgTimer);
  if (ms) msgTimer = setTimeout(() => m.classList.add('hidden'), ms);
}

/* ---------------- Acciones ---------------- */
function select() {
  const item = currentItem();
  if (!item) return;
  if (item.tipo === 'evento') { showMsg(`${item.icono}  ${item.titulo} — ${fmtSkyDate(item.fecha)}`, 5000); return; }
  if (item.tipo === 'video') openVideo(item); else openPlayer(item);
}

function openVideo(item) {
  addHistory(item);
  if (!audio.paused) audio.pause();
  if (window.EurekaNative) window.EurekaNative.openYouTube(item.id);
  else window.open('https://www.youtube.com/watch?v=' + item.id, '_blank');
}

const audio = $('#audio');
let pendingSeek = 0, lastSave = 0;

function openPlayer(item) {
  addHistory(item);
  ui.player = true;
  $('#player').classList.remove('hidden');
  $('#pImg').src = item.img || '';
  $('#pBg').style.backgroundImage = item.img ? `url("${item.img}")` : 'none';
  $('#pSource').textContent = item.fuente;
  $('#pTitle').textContent = item.titulo;
  $('#pDesc').textContent = item.descripcion || '';
  if (audio.dataset.src !== item.audio) {
    audio.dataset.src = item.audio;
    audio.dataset.title = item.titulo;
    pendingSeek = store.get('pos:' + item.audio)?.v || 0; // retoma donde lo dejaste
    audio.src = item.audio;
  }
  audio.play().catch(() => showMsg('No se pudo reproducir este episodio'));
}
function closePlayer() {
  ui.player = false;
  $('#player').classList.add('hidden');
  updateNowPlaying();
  refreshHistory();
}
function togglePlay() {
  if (!audio.src) return;
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
function seek(d) {
  if (!isFinite(audio.duration)) return;
  audio.currentTime = Math.min(Math.max(0, audio.currentTime + d), audio.duration - 1);
}
function updateNowPlaying() {
  const np = $('#nowPlaying');
  const on = !ui.player && audio.src && !audio.paused;
  np.classList.toggle('hidden', !on);
  if (on) np.textContent = '🎧  ' + (audio.dataset.title || 'Sonando');
}

audio.addEventListener('loadedmetadata', () => { if (pendingSeek) { audio.currentTime = pendingSeek; pendingSeek = 0; } });
audio.addEventListener('timeupdate', () => {
  const d = audio.duration, t = audio.currentTime;
  $('#pBar').style.width = isFinite(d) ? (t / d * 100) + '%' : '0';
  $('#pTime').textContent = `${clock(t)} / ${clock(d)}`;
  if (Date.now() - lastSave > 10000) { lastSave = Date.now(); store.set('pos:' + audio.dataset.src, t); }
});
['play', 'pause'].forEach((ev) => audio.addEventListener(ev, () => {
  $('#pState').textContent = audio.paused ? '❚❚  En pausa' : '▶  Reproduciendo';
  updateNowPlaying();
}));
audio.addEventListener('ended', () => { store.set('pos:' + audio.dataset.src, 0); removeHistory(audio.dataset.src); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshHistory(); });

/* ---------------- Búsqueda ---------------- */
const searchInput = $('#searchInput');
const searchInputFocused = () => document.activeElement === searchInput;
const normTxt = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function focusHeader() {
  ui.headerFocus = true;
  $('#searchBtn').classList.add('focused');
  applyFocus();
}
function leaveHeader() {
  ui.headerFocus = false;
  $('#searchBtn').classList.remove('focused');
  applyFocus();
}
function openSearchBar() {
  ui.headerFocus = false;
  $('#searchBtn').classList.remove('focused');
  $('#searchBtn').classList.add('hidden');
  $('#searchBar').classList.remove('hidden');
  searchInput.value = ui.lastQuery || '';
  searchInput.focus(); // en la tele, OK sobre el campo abre el teclado
  applyFocus();
}
function closeSearchBar() {
  searchInput.blur();
  $('#searchBar').classList.add('hidden');
  $('#searchBtn').classList.remove('hidden');
  applyFocus();
}

/** Todo lo descargado de tus canales y podcasts (caché local), para buscar al instante. */
function localIndex() {
  const out = [], seen = new Set();
  const add = (it) => { const k = keyOf(it); if (k && !seen.has(k)) { seen.add(k); out.push(it); } };
  (ui.home?.rows || ui.rows).forEach((r) => r.items.forEach(add));
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    const m = k && k.match(/^eureka:(rss|pl|ep):(.*)$/);
    if (!m) continue;
    try {
      let items = JSON.parse(localStorage.getItem(k)).v || [];
      if (m[1] === 'rss') items = applyDurations(items, store.get('dur:' + m[2])?.v);
      items.forEach(add);
    } catch { /* entrada rota */ }
  }
  return out;
}
function searchLocal(q) {
  const terms = normTxt(q).split(/\s+/).filter(Boolean);
  return localIndex()
    .filter((it) => { const t = normTxt(`${it.titulo} ${it.fuente}`); return terms.every((w) => t.includes(w)); })
    .sort(byDate).slice(0, 40);
}

/** Búsqueda general en YouTube (página de resultados, como hace el navegador). */
async function searchYouTube(q) {
  const html = await httpGet('https://www.youtube.com/results?hl=es&gl=ES&search_query=' + encodeURIComponent(q), YT_HEADERS);
  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) return [];
  const out = [], seen = new Set();
  const push = (v) => { if (v.id && !seen.has(v.id)) { seen.add(v.id); out.push({ tipo: 'video', img: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`, ...v }); } };
  (function walk(o) {
    if (!o || typeof o !== 'object' || out.length >= 30) return;
    if (o.videoRenderer) {
      const v = o.videoRenderer;
      if (v.lengthText) push({ // sin duración = directo; los Shorts usan otro formato y no entran
        id: v.videoId,
        titulo: (v.title?.runs || []).map((r) => r.text).join(''),
        fuente: v.ownerText?.runs?.[0]?.text || 'YouTube',
        duracion: v.lengthText.simpleText || '',
        vistasTxt: v.viewCountText?.simpleText || '',
        fechaTxt: v.publishedTimeText?.simpleText || '',
      });
      return;
    }
    if (o.lockupViewModel?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const l = o.lockupViewModel, md = l.metadata?.lockupMetadataViewModel;
      const s = JSON.stringify(l);
      push({
        id: l.contentId,
        titulo: md?.title?.content || '',
        fuente: (s.match(/"metadataParts":\[\{"text":\{"content":"([^"]+)"/) || [])[1] || 'YouTube',
        duracion: (s.match(/"thumbnailBadgeViewModel":\{.{0,300}?"text":"(\d+(?::\d\d)+)"/) || [])[1] || '',
      });
      return;
    }
    for (const k in o) walk(o[k]);
  })(JSON.parse(m[1]));
  return out;
}

/** Cambia las filas de inicio por las de resultados (Atrás vuelve a inicio). */
function showSearchResults(q) {
  ui.lastQuery = q;
  if (!ui.home) {
    ui.home = { rows: ui.rows, row: ui.row, cols: ui.cols, nodes: [...$('#rows').children] };
  }
  $('#rows').replaceChildren();
  ui.rows = [
    createRow({ titulo: `En Eureka · “${q}”`, tipo: 'busqueda' }),
    createRow({ titulo: `En YouTube · “${q}”`, tipo: 'busqueda' }),
  ];
  ui.row = 0; ui.cols = []; ui.userMoved = false;
  $('#heroSource').textContent = '🔍  Búsqueda';
  $('#heroTitle').textContent = `Buscando “${q}”…`;
  $('#heroMeta').textContent = ''; $('#heroDesc').textContent = ''; $('#heroImg').style.backgroundImage = 'none';
  let done = 0;
  const finish = () => {
    if (++done === 2 && ui.rows.every((r) => !r.items.length)) {
      $('#heroTitle').textContent = `Sin resultados para “${q}”`;
      $('#heroMeta').textContent = 'Pulsa Atrás para volver';
    }
  };
  fillRow(0, searchLocal(q), false); finish();
  searchYouTube(q).then((items) => fillRow(1, items, false))
    .catch(() => { fillRow(1, [], false); showMsg('No se pudo buscar en YouTube'); })
    .finally(finish);
}
function exitSearchResults() {
  if (!ui.home) return;
  $('#rows').replaceChildren(...ui.home.nodes);
  ({ rows: ui.rows, row: ui.row, cols: ui.cols } = ui.home);
  ui.home = null;
  applyFocus();
}
function submitSearch() {
  const q = searchInput.value.trim();
  if (!q) return;
  closeSearchBar();
  showSearchResults(q);
}

/* ---------------- Mando ---------------- */
window.eurekaBack = () => {
  if (ui.player) { closePlayer(); return true; }
  if (searchInputFocused() || !$('#searchBar').classList.contains('hidden')) { closeSearchBar(); return true; }
  if (ui.headerFocus) { leaveHeader(); return true; }
  if (ui.home) { exitSearchResults(); return true; }
  const first = firstRow();
  if (ui.row !== first || (ui.cols[ui.row] || 0) !== 0) {
    ui.cols[ui.row] = 0; ui.row = first; ui.cols[first] = 0; applyFocus();
    return true;
  }
  return false; // salir de la app
};
window.eurekaPause = () => { if (!audio.paused) audio.pause(); };

document.addEventListener('keydown', (e) => {
  const k = e.key;
  if (searchInputFocused()) {
    // Con el campo vacío, OK abre el teclado de la tele; con texto (o "Buscar" en el teclado), busca
    if (k === 'Enter' && searchInput.value.trim()) { e.preventDefault(); submitSearch(); }
    else if (k === 'ArrowDown' || k === 'Escape') { e.preventDefault(); closeSearchBar(); }
    return; // el resto de teclas van al campo de texto
  }
  if (ui.headerFocus && !ui.player) {
    e.preventDefault();
    if (k === 'Enter' || k === ' ') openSearchBar();
    else if (k === 'ArrowDown' || k === 'Escape' || k === 'Backspace') leaveHeader();
    return;
  }
  if (k === 'BrowserSearch' || k === '/') { e.preventDefault(); openSearchBar(); return; }
  let handled = true;
  if (k === 'MediaPlayPause' || e.keyCode === 179) togglePlay();
  else if (ui.player) {
    if (k === 'Enter' || k === ' ') togglePlay();
    else if (k === 'ArrowLeft' || k === 'MediaRewind') seek(-15);
    else if (k === 'ArrowRight' || k === 'MediaFastForward') seek(30);
    else if (k === 'Escape' || k === 'Backspace' || k === 'GoBack') closePlayer();
    else handled = false;
  } else {
    ui.userMoved = true;
    switch (k) {
      case 'ArrowUp': moveRow(-1); break;
      case 'ArrowDown': moveRow(1); break;
      case 'ArrowLeft': moveCol(-1); break;
      case 'ArrowRight': moveCol(1); break;
      case 'Enter': case ' ': select(); break;
      case 'Escape': case 'Backspace': case 'GoBack': window.eurekaBack(); break;
      default: handled = false;
    }
  }
  if (handled) e.preventDefault();
});

/* ---------------- Arranque ---------------- */
function loadSection(sec, allChannels) {
  if (sec.tipo === 'historial') return Promise.resolve(historyItems());
  if (DEMO) return demoItems(sec);
  if (sec.tipo === 'tendencias') {
    return Promise.allSettled(allChannels.map(youtubeVideos)).then((res) =>
      res.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])).sort(byTrend).slice(0, sec.max || 20));
  }
  if (sec.tipo === 'novedades') {
    return Promise.allSettled(allChannels.map(youtubeVideos)).then((res) =>
      res.flatMap((r) => (r.status === 'fulfilled' ? r.value.slice(0, 4) : [])).sort(byDate).slice(0, sec.max || 20));
  }
  if (sec.tipo === 'youtube') {
    // Orden por tendencia salvo que la sección diga "orden": "fecha"
    const order = sec.orden === 'fecha' ? byDate : sec.orden === 'lista' ? ((a, b) => (a.pos ?? 0) - (b.pos ?? 0)) : byTrend;
    return Promise.allSettled(sec.canales.map(youtubeVideos)).then((res) => {
      res.forEach((r, i) => r.status === 'rejected' && console.warn(sec.canales[i].nombre, r.reason));
      return res.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])).sort(order).slice(0, sec.max || 20);
    });
  }
  if (sec.tipo === 'cielo') return skyCalendar();
  if (sec.tipo === 'podcast') return podcastEpisodes(sec).then((eps) => eps.slice(0, sec.max || 15));
  return Promise.resolve([]);
}

function demoItems(sec) {
  const n = 10, audio = sec.tipo === 'podcast';
  const fuente = audio ? sec.titulo.replace('Podcast · ', '') : (sec.canales?.[0]?.nombre || 'Varios canales');
  return new Promise((ok) => setTimeout(() => ok(Array.from({ length: n }, (_, i) => ({
    tipo: audio ? 'audio' : 'video', id: 'demo' + i, titulo: `${sec.titulo}: ejemplo ${i + 1} con un título largo para probar el recorte`,
    fecha: new Date(Date.now() - i * 2 * DAY).toISOString(), fuente, img: '',
    duracion: audio ? String(3600 + i * 300) : `${8 + i}:${String(i * 7 % 60).padStart(2, '0')}`, vistas: 150000 / (i + 1), descripcion: audio ? 'Descripción de ejemplo del episodio.' : '',
  }))), 300 + Math.random() * 700));
}

async function init() {
  let cfg;
  try {
    cfg = await (await fetch('content.json', { cache: 'no-store' })).json();
  } catch (e) {
    $('#heroTitle').textContent = 'Error en content.json';
    showMsg('Revisa que content.json sea un JSON válido.', 0);
    return;
  }
  const seen = new Set();
  // "novedades": false en una sección la deja fuera de la fila Novedades (p. ej. canales en inglés)
  const allChannels = cfg.secciones.filter((s) => s.tipo === 'youtube' && s.novedades !== false).flatMap((s) => s.canales)
    .filter((c) => { const k = c.id || c.url; if (seen.has(k)) return false; seen.add(k); return true; });
  // Secciones con "arriba": true (p. ej. Favoritos) van antes de Tendencias y Novedades
  const sections = [
    { titulo: '▶ Seguir viendo', tipo: 'historial' },
    ...cfg.secciones.filter((s) => s.arriba),
    ...(cfg.tendencias !== false ? [{ titulo: '🔥 Tendencias', tipo: 'tendencias' }] : []),
    ...(cfg.novedades !== false ? [{ titulo: 'Novedades', tipo: 'novedades' }] : []),
    ...cfg.secciones.filter((s) => !s.arriba),
  ];
  ui.rows = sections.map(createRow);
  sections.forEach((sec, i) => loadSection(sec, allChannels)
    .then((items) => fillRow(i, items))
    .catch((err) => { console.warn(sec.titulo, err); fillRow(i, []); }));
}

init();
