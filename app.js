'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

/* ---------- Storage ---------- */
function openDB(name, store, options) {
  return new Promise((res, rej) => {
    const q = indexedDB.open(name, 1);
    q.onupgradeneeded = () => q.result.createObjectStore(store, options);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
let dataDB, audioDB;
function tx(db, store, mode, fn) {
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const q = fn(t.objectStore(store));
    t.oncomplete = () => res(q && q.result);
    t.onerror = t.onabort = () => rej(t.error);
  });
}
const allLessons = () => tx(dataDB, 'lessons', 'readonly', s => s.getAll());
const saveLesson = l => tx(dataDB, 'lessons', 'readwrite', s => s.put(l)).catch(() => toast('Could not save. Storage may be full or blocked.'));
const removeLesson = id => tx(dataDB, 'lessons', 'readwrite', s => s.delete(id));

const settings = { voice: 'af_heart', speed: 1 };
try { Object.assign(settings, JSON.parse(localStorage.getItem('wordpalace-settings') || '{}')); } catch {}
const saveSettings = () => { try { localStorage.setItem('wordpalace-settings', JSON.stringify(settings)); } catch {} };
const VOICES = { af_heart: 'Heart', af_bella: 'Bella', am_michael: 'Michael', am_fenrir: 'Fenrir' };

/* ---------- Voice engine ---------- */
const Voice = {
  memory: new Map(), pending: new Map(), queue: [], active: null, worker: null, failed: false,
  status: '', prep: { done: 0, total: 0, id: 0 }, token: 0, player: new Audio(), cancelPlay: null, unlocked: false,
  key: (text, voice = settings.voice) => voice + '|' + text,
  setStatus(s) { this.status = s; this.paint(); },
  paint() {
    const el = $('#voiceBar'); if (!el) return;
    const { done, total } = this.prep;
    el.innerHTML = this.failed ? 'Natural voice is unavailable. Using your device\'s English voice if it has one. <button data-retry>Retry</button>'
      : total ? `${done < total ? 'Preparing voices' : 'Voices ready'}: ${done}/${total}<progress max="${total}" value="${done}"></progress><small>${esc(done < total ? this.status : '')}</small>` : '';
    const b = $('[data-retry]', el); if (b) b.onclick = () => { this.failed = false; if (current) this.prepare(current); };
  },
  startWorker() {
    if (this.worker) return;
    this.setStatus('Loading voice model. The first download needs internet.');
    this.worker = new Worker('tts-worker.js', { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'download') return this.setStatus(`Downloading voice model: ${data.percent}%`);
      if (data.type === 'fatal') return this.fail(data.error);
      const job = this.active; if (!job || job.id !== data.id) return;
      this.active = null;
      if (data.type === 'done') {
        const url = URL.createObjectURL(data.blob);
        this.memory.set(job.key, url);
        tx(audioDB, 'clips', 'readwrite', s => s.put(data.blob, job.key)).catch(() => {});
        this.setStatus('');
        job.resolve(url);
      } else job.reject(new Error(data.error));
      this.pending.delete(job.key);
      this.pump();
    };
    this.worker.onerror = e => this.fail(e.message || 'worker error');
  },
  fail(error) {
    console.warn('Kokoro failed:', error);
    this.failed = true;
    this.worker?.terminate(); this.worker = null;
    for (const j of [this.active, ...this.queue]) if (j) j.reject(new Error('tts failed'));
    this.active = null; this.queue = []; this.pending.clear();
    this.paint();
  },
  pump() {
    if (this.active || !this.queue.length || this.failed) return;
    this.startWorker();
    this.active = this.queue.shift();
    this.worker.postMessage({ id: this.active.id, text: this.active.text, voice: this.active.voice });
  },
  // Returns a promise of an object URL. Same text+voice is generated only once.
  get(text, urgent = false) {
    const voice = settings.voice, key = this.key(text, voice);
    if (this.memory.has(key)) return Promise.resolve(this.memory.get(key));
    let job = this.pending.get(key);
    if (job) {
      if (urgent) { const i = this.queue.indexOf(job); if (i > 0) this.queue.unshift(...this.queue.splice(i, 1)); }
      return job.promise;
    }
    job = { id: uid(), key, text, voice };
    job.promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
    this.pending.set(key, job);
    tx(audioDB, 'clips', 'readonly', s => s.get(key)).catch(() => null).then(blob => {
      if (blob) {
        const url = URL.createObjectURL(blob);
        this.memory.set(key, url); this.pending.delete(key); job.resolve(url);
      } else if (this.failed) {
        this.pending.delete(key); job.reject(new Error('tts failed'));
      } else {
        urgent || job.urgent ? this.queue.unshift(job) : this.queue.push(job);
        this.pump();
      }
    });
    job.urgent = urgent;
    return job.promise;
  },
  prepare(lesson) {
    // Drop queued background work from a previously opened lesson or voice.
    for (const j of this.queue) { this.pending.delete(j.key); j.reject(new Error('cancelled')); }
    this.queue = [];
    const texts = [...new Set([...lesson.words.map(w => w.text), ...lesson.sentences])];
    const id = this.prep.id + 1;
    this.prep = { done: 0, total: texts.length, id };
    this.paint();
    for (const t of texts) this.get(t).then(() => { if (this.prep.id === id) { this.prep.done++; this.paint(); } }, () => {});
  },
  unlock() {
    if (this.unlocked) return;
    this.unlocked = true;
    this.player.src = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
    this.player.play().catch(() => (this.unlocked = false));
  },
  stop() {
    this.token++;
    this.player.pause();
    window.speechSynthesis?.cancel();
    this.cancelPlay?.(); this.cancelPlay = null;
  },
  // Resolves true when playback finished, false when cancelled or impossible.
  async say(text, rate = 1) {
    this.stop();
    const token = this.token;
    let url;
    if (!this.memory.has(this.key(text)) && !this.failed) toast('Preparing voice…');
    try { url = await this.get(text, true); } catch { if (!this.failed) return false; }
    if (token !== this.token) return false;
    $('#toast').textContent === 'Preparing voice…' && ($('#toast').hidden = true);
    return url ? this.playUrl(url, rate) : this.system(text, rate);
  },
  playUrl(url, rate) {
    return new Promise(resolve => {
      const a = this.player;
      const end = ok => { a.onended = a.onerror = null; this.cancelPlay = null; resolve(ok); };
      this.cancelPlay = () => end(false);
      a.onended = () => end(true);
      a.onerror = () => end(false);
      a.src = url;
      a.preservesPitch = a.webkitPreservesPitch = true;
      a.defaultPlaybackRate = a.playbackRate = rate;
      a.play().catch(() => { toast('Tap again to play the sound.'); end(false); });
    });
  },
  system(text, rate) {
    const list = window.speechSynthesis?.getVoices() || [];
    const find = lang => list.find(v => v.lang.replace('_', '-').toLowerCase() === lang);
    const v = find('en-us') || find('en-ca');
    if (!v) { toast('No English voice is available on this device.'); return Promise.resolve(false); }
    return new Promise(resolve => {
      const u = new SpeechSynthesisUtterance(text);
      u.voice = v; u.lang = v.lang; u.rate = rate;
      this.cancelPlay = () => resolve(false);
      u.onend = () => resolve(true);
      u.onerror = () => resolve(false);
      speechSynthesis.speak(u);
    });
  }
};
document.addEventListener('pointerdown', () => Voice.unlock(), { capture: true });
window.speechSynthesis?.getVoices();

/* ---------- Words and story ---------- */
const IRREGULAR = { go: 'goes went gone', see: 'saw seen', say: 'said', come: 'came', take: 'took taken', get: 'got gotten', make: 'made', run: 'ran', eat: 'ate eaten', child: 'children', man: 'men', woman: 'women', buy: 'bought', think: 'thought', find: 'found', know: 'knew known', give: 'gave given', leave: 'left', foot: 'feet', mouse: 'mice', leaf: 'leaves', keep: 'kept', tell: 'told', feel: 'felt' };
function forms(word) {
  const parts = word.toLowerCase().split(' ');
  const w = parts.pop(), head = parts.length ? parts.join(' ') + ' ' : '';
  const f = new Set([w, w + 's', w + 'es', w + 'ed', w + 'ing', w + 'd', w + 'er', w + 'est', ...(IRREGULAR[w]?.split(' ') || [])]);
  if (/[^aeiou]y$/.test(w)) ['ies', 'ied', 'ier', 'iest'].forEach(s => f.add(w.slice(0, -1) + s));
  if (/e$/.test(w)) ['ing', 'er', 'est'].forEach(s => f.add(w.slice(0, -1) + s));
  if (/^[^aeiou]*[aeiou][^aeiouwxy]$/.test(w) && w.length > 2) ['ed', 'ing', 'er', 'est'].forEach(s => f.add(w + w.slice(-1) + s));
  return [...f].map(x => head + x);
}
const wordRe = (word, flags = 'i') => new RegExp('\\b(' + forms(word).sort((a, b) => b.length - a.length)
  .map(f => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')).join('|') + ')\\b', flags);
function findInStory(word, sentences) {
  const re = wordRe(word);
  for (let i = 0; i < sentences.length; i++) {
    const m = re.exec(sentences[i]);
    if (m) return { sentence: i, index: m.index, match: m[0] };
  }
  return null;
}
function orderWords(texts, sentences) {
  const seen = new Set();
  return texts.map(t => t.trim().replace(/\s+/g, ' ')).filter(t => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .map((t, i) => ({ t, i, at: findInStory(t, sentences) }))
    .sort((a, b) => (a.at?.sentence ?? 1e9) - (b.at?.sentence ?? 1e9) || (a.at?.index ?? 0) - (b.at?.index ?? 0) || a.i - b.i)
    .map(x => x.t);
}
// Splits after end punctuation only before a new capital, so '"Look!" she says.' stays whole.
const splitSentences = text => text
  .replace(/([.!?…]+["'”’]?)[ \t]+(?=["'“‘]?[A-Z0-9])/g, '$1\n')
  .replace(/\b(Mr|Mrs|Ms|Dr|St)\.\n/g, '$1. ')
  .split('\n').map(s => s.trim()).filter(Boolean);
function highlight(sentence, words) {
  const spans = [];
  for (const w of words) for (const m of sentence.matchAll(wordRe(w.text, 'gi'))) spans.push([m.index, m.index + m[0].length]);
  spans.sort((a, b) => a[0] - b[0]);
  let out = '', pos = 0;
  for (const [a, b] of spans) if (a >= pos) { out += esc(sentence.slice(pos, a)) + '<mark>' + esc(sentence.slice(a, b)) + '</mark>'; pos = b; }
  return out + esc(sentence.slice(pos));
}

/* ---------- Auto picture ---------- */
const EMOJI = { 'art museum': '🏛️🖼️', class: '🧑‍🏫📚', ad: '📰📣', check: '🔍✅', date: '📅', uncle: '👨‍🌾', farm: '🚜🐄', then: '⏰➡️', frown: '☹️', angrily: '😠💢', country: '🌾🏡', city: '🏙️', beautiful: '🌈✨', boring: '🥱', dirty: '👕💩', bug: '🐛', everywhere: '🐜🐜🐜', promise: '🤝', garden: '🌷🌻', help: '🆘🙋', out: '🚪🏃', daughter: '👧❤️', 'young lady': '👩‍🎓', apple: '🍎', dog: '🐶', cat: '🐱', book: '📖', school: '🏫', house: '🏠', tree: '🌳', water: '💧', sun: '☀️', moon: '🌙', car: '🚗', bus: '🚌', family: '👨‍👩‍👧', mother: '👩', father: '👨', friend: '🧑‍🤝‍🧑', food: '🍱', happy: '😊', sad: '😢', run: '🏃', eat: '🍽️', sleep: '😴', read: '📖', bird: '🐦', fish: '🐟', flower: '🌸', rain: '🌧️', park: '🏞️', market: '🛒', teacher: '🧑‍🏫' };
const FALLBACK = ['🎈', '🎁', '🧸', '🔔', '🪁', '🧩', '🎨', '🔑', '🏮', '🪄', '🎲', '🛎️', '🧭', '🪴', '🕯️', '📦'];
function autoLayout(n) {
  const cols = n <= 5 ? 1 : n <= 14 ? 2 : 3, rows = Math.max(1, Math.ceil(n / cols));
  return Array.from({ length: n }, (_, i) => {
    const row = i / cols | 0, c = i % cols, col = row % 2 ? cols - 1 - c : c;
    return { x: (col + .5) / cols, y: .07 + (row + .5) * .9 / rows };
  });
}
function drawPalace(words) {
  const c = document.createElement('canvas'); c.width = 900; c.height = 1600;
  const g = c.getContext('2d');
  const bg = g.createLinearGradient(0, 0, 0, 1600);
  bg.addColorStop(0, '#d9ecff'); bg.addColorStop(.5, '#fff1cf'); bg.addColorStop(1, '#e3f5d0');
  g.fillStyle = bg; g.fillRect(0, 0, 900, 1600);
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = '80px sans-serif'; g.fillText('🏰', 450, 60);
  const pos = autoLayout(words.length);
  const rowH = 1440 / Math.max(1, Math.ceil(words.length / (words.length <= 5 ? 1 : words.length <= 14 ? 2 : 3)));
  g.strokeStyle = '#c99b5b'; g.lineWidth = 16; g.setLineDash([28, 18]); g.beginPath();
  pos.forEach((p, i) => g[i ? 'lineTo' : 'moveTo'](p.x * 900, p.y * 1600));
  g.stroke(); g.setLineDash([]);
  const size = Math.min(100, rowH * .45);
  pos.forEach((p, i) => {
    const x = p.x * 900, y = p.y * 1600;
    g.fillStyle = ['#ffffff', '#fdebf3', '#eef0ff', '#effbe9'][i % 4];
    g.beginPath(); g.arc(x, y, Math.min(125, rowH * .47), 0, 7); g.fill();
    const art = EMOJI[words[i].toLowerCase()] || FALLBACK[i % FALLBACK.length] + (i >= FALLBACK.length ? '⭐' : '');
    g.fillStyle = '#000'; g.font = `${size}px sans-serif`;
    g.fillText(art, x, y - rowH * .12, 270);
  });
  return c.toDataURL('image/jpeg', .85);
}
// Label sits below the emoji inside its scene.
const labelPositions = n => autoLayout(n).map(p => ({ x: p.x, y: p.y + (n ? .025 : 0) }));

function buildLesson({ id, title, wordTexts, sentences, image, old }) {
  const texts = orderWords(wordTexts, sentences);
  const auto = !image;
  const pos = labelPositions(texts.length);
  const samePicture = old && (auto ? old.auto && old.words.map(w => w.text).join('|') === texts.join('|') : old.image === image);
  const words = texts.map((text, i) => {
    const prev = old?.words.find(w => w.text.toLowerCase() === text.toLowerCase());
    return { id: prev?.id || uid(), text, x: samePicture && prev ? prev.x : pos[i].x, y: samePicture && prev ? prev.y : pos[i].y, box: samePicture && prev?.box || null };
  });
  return {
    id: id || uid(), title: title.trim() || 'My Palace', sentences, words, image: image || drawPalace(texts), auto,
    labelsInImage: !!(samePicture && old.labelsInImage), masks: samePicture && old.masks || [], stats: old?.stats || {}, results: old?.results || [], created: old?.created || Date.now()
  };
}
async function addSample() {
  const s = window.WP_SAMPLE; if (!s) return;
  const lesson = buildLesson({ id: 'sample-uncle-ravi', title: s.title, wordTexts: s.words, sentences: s.sentences, image: s.image });
  if (s.image) {
    lesson.labelsInImage = s.labelsInImage;
    lesson.masks = s.masks || [];
    for (const w of lesson.words) {
      const b = s.boxes[w.text], at = s.positions?.[w.text];
      if (b) { w.x = b[0]; w.y = b[1]; w.box = [b[2], b[3]]; } else if (at) [w.x, w.y] = at;
    }
  }
  await saveLesson(lesson);
}

/* ---------- Progress ---------- */
const stat = (l, id) => l.stats[id] || { tries: 0, correct: 0, wrong: false, heard: 0, last: 0 };
function progressOf(l) {
  const st = l.words.map(w => ({ w, s: stat(l, w.id) }));
  const tries = st.reduce((n, x) => n + x.s.tries, 0), correct = st.reduce((n, x) => n + x.s.correct, 0);
  const learned = st.filter(x => x.s.correct > 0 && !x.s.wrong).length;
  const wrong = st.filter(x => x.s.wrong).map(x => x.w);
  // Review: wrong words, plus learned words not practiced for 3 days.
  const review = st.filter(x => x.s.wrong || (x.s.correct && Date.now() - x.s.last > 3 * 864e5)).map(x => x.w);
  return { total: l.words.length, learned, wrong, review, accuracy: tries ? Math.round(correct / tries * 100) : 0, percent: l.words.length ? Math.round(learned / l.words.length * 100) : 0 };
}

/* ---------- Views ---------- */
let current = null, draft = null, tour = 0, ocr = null;
function stopAll() { tour++; Voice.stop(); $$('.now').forEach(e => e.classList.remove('now')); }
function screen(title, back, html) {
  stopAll();
  $('#app').innerHTML = `<header>${back ? '<button id="back" aria-label="Back">‹ Back</button>' : ''}<h1>${esc(title)}</h1></header><main>${html}</main>`;
  if (back) $('#back').onclick = () => { cancelOCR(); back(); };
  scrollTo(0, 0);
}
const on = (sel, fn) => $$(sel).forEach(e => (e.onclick = ev => fn(e, ev)));

async function home() {
  current = null; draft = null;
  const lessons = (await allLessons()).sort((a, b) => a.created - b.created);
  screen('Word Palace', null, `<div class="row"><button class="primary grow" id="new">＋ New Palace</button><button id="settings">Settings</button></div>
    ${lessons.map(l => { const p = progressOf(l); return `<div class="card" data-id="${esc(l.id)}"><b>${esc(l.title)}</b>
      <progress max="100" value="${p.percent}"></progress><small>${p.learned}/${p.total} words learned (${p.percent}%)</small>
      <div class="row"><button class="primary grow" data-a="open">Open</button><button data-a="edit">Edit</button><button data-a="del">Delete</button></div></div>`; }).join('') || '<p class="muted">No lessons yet.</p>'}
    ${window.WP_SAMPLE && !lessons.some(l => l.id === 'sample-uncle-ravi') ? '<button id="restore">Restore Sample</button>' : ''}`);
  on('#new', () => newPalace());
  on('#settings', () => settingsView());
  on('#restore', async () => { await addSample(); home(); });
  on('[data-a]', async b => {
    const l = lessons.find(x => x.id === b.closest('[data-id]').dataset.id);
    if (b.dataset.a === 'open') palace(l);
    else if (b.dataset.a === 'edit') { draft = draftFrom(l); checkStory(); }
    else if (confirm(`Delete "${l.title}" and its study history?`)) { await removeLesson(l.id); home(); }
  });
}
const draftFrom = l => ({ id: l.id, title: l.title, words: l.words.map(w => w.text).join('\n'), sentences: l.sentences.join('\n'), image: l.auto ? null : l.image, old: l, photos: [] });

/* ---------- New Palace and OCR ---------- */
function cancelOCR() {
  if (!ocr) return;
  ocr.cancelled = true; ocr.worker?.terminate(); ocr = null;
}
const loadScript = src => new Promise((res, rej) => {
  const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => { s.remove(); rej(new Error('load failed')); }; document.head.append(s);
});
// Short lines without end punctuation are treated as word-list entries; the rest as story text.
function sortOCR(text) {
  const words = [], story = [];
  for (let line of text.split('\n')) {
    line = line.replace(/\s+/g, ' ').trim();
    if (!/[A-Za-z]{2}/.test(line)) continue;
    const clean = line.replace(/^[\d.)\]\-•*\s]+/, '');
    if (clean.split(' ').length <= 3 && !/[.!?]["'”]?$/.test(clean)) {
      const w = clean.replace(/[^A-Za-z' \-]/g, '').trim(); if (w) words.push(w);
    } else story.push(line);
  }
  return { words, sentences: splitSentences(story.join(' ')) };
}
async function readPhotos() {
  if (!draft.photos.length) return toast('Add a photo first.');
  const job = (ocr = { cancelled: false });
  const d = draft;
  const show = (msg, v) => { if (job.cancelled) return; $('#ocrBox').hidden = false; $('#ocrMsg').textContent = msg; $('#ocrBar').value = v; };
  $('#read').disabled = true;
  try {
    show('Loading text reader…', 0);
    if (!window.Tesseract) await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js');
    if (job.cancelled) return;
    let i = 0;
    job.worker = await Tesseract.createWorker('eng', 1, { logger: m => show(`Photo ${i + 1}/${d.photos.length}: ${m.status}`, (i + (m.status === 'recognizing text' ? m.progress : 0)) / d.photos.length) });
    if (job.cancelled) return job.worker.terminate();
    let text = '';
    for (; i < d.photos.length; i++) {
      const { data } = await job.worker.recognize(d.photos[i].file);
      if (job.cancelled) return;
      text += data.text + '\n';
    }
    await job.worker.terminate();
    const found = sortOCR(text);
    const add = (id, lines) => { $(id).value = [$(id).value.trim(), ...lines].filter(Boolean).join('\n'); };
    add('#words', found.words); add('#sentences', found.sentences);
    d.words = $('#words').value; d.sentences = $('#sentences').value;
    show('Done. Please check and fix the words and sentences.', 1);
  } catch (e) {
    console.warn(e);
    if (!job.cancelled) show('Could not read the photos. Check your internet connection or type the text.', 0);
  } finally {
    if (!job.cancelled) { ocr = null; const b = $('#read'); if (b) b.disabled = false; }
  }
}
function newPalace() {
  draft ||= { title: '', words: '', sentences: '', image: null, photos: [] };
  screen('New Palace', home, `<div class="row"><label class="btn grow">📷 Camera<input type="file" accept="image/*" capture="environment" id="cam" hidden></label>
    <label class="btn grow">🖼️ Gallery<input type="file" accept="image/*" multiple id="gal" hidden></label></div>
    <div class="thumbs" id="thumbs"></div><div class="row"><button class="primary grow" id="read">Read Photos</button></div>
    <div id="ocrBox" class="card" hidden><span id="ocrMsg"></span><progress id="ocrBar" max="1" value="0"></progress><button id="cancel">Cancel</button></div>
    <p class="muted">Text reading can make mistakes. Check every word before you continue. You can also type.</p>
    <label for="words">Words (one per line)</label><textarea id="words">${esc(draft.words)}</textarea>
    <label for="sentences">Sentences</label><textarea id="sentences">${esc(draft.sentences)}</textarea>
    <div class="row"><button class="primary grow" id="next">Next</button></div>`);
  const thumbs = () => {
    $('#thumbs').innerHTML = draft.photos.map((p, i) => `<div><img src="${p.url}" alt="Photo ${i + 1}"><button data-rm="${i}">Remove</button></div>`).join('');
    on('[data-rm]', b => { URL.revokeObjectURL(draft.photos.splice(+b.dataset.rm, 1)[0].url); thumbs(); });
  };
  for (const input of [$('#cam'), $('#gal')]) input.onchange = () => { for (const file of input.files) draft.photos.push({ file, url: URL.createObjectURL(file) }); input.value = ''; thumbs(); };
  thumbs();
  for (const id of ['words', 'sentences']) $('#' + id).oninput = e => (draft[id] = e.target.value);
  on('#read', readPhotos);
  on('#cancel', () => { cancelOCR(); $('#ocrBox').hidden = true; $('#read').disabled = false; });
  on('#next', () => {
    if (!draft.words.split(/[\n,]/).some(s => s.trim()) || !draft.sentences.trim()) return toast('Add at least one word and one sentence.');
    cancelOCR(); checkStory();
  });
}

/* ---------- Check the Story ---------- */
const readDraft = () => ({ words: draft.words.split(/[\n,]/), sentences: splitSentences(draft.sentences) });
function makePrompt(title, words, sentences) {
  return `Create one vertical 9:16 "memory palace" cartoon illustration for children aged 8 to 10.
Lesson: ${title}

Full story, in order:
${sentences.map((s, i) => `${i + 1}. ${s}`).join('\n')}

Show every one of these ${words.length} vocabulary words, each as a specific object or action, in this order:
${words.map((w, i) => { const at = findInStory(w, sentences); return `${i + 1}. "${w}" - draw a clear, concrete object or action that shows this meaning${at ? ` (story context: ${sentences[at.sentence]})` : ''}`; }).join('\n')}

Rules:
- Connect all the scenes with one easy-to-follow path that starts at the top and moves through them in the order above.
- Keep the same characters, with the same faces, hair and clothes, in every scene.
- Use a bright, friendly, memorable cartoon style for elementary school students.
- Give each scene its own clear space.
- The picture must contain no text, letters, numbers, captions or labels. The list order above is only for layout.`;
}
async function fileToImage(file, max = 1600) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = img.width * k; c.height = img.height * k;
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', .86);
  } finally { URL.revokeObjectURL(url); }
}
function checkStory() {
  const d = draft;
  let r = readDraft();
  const ordered = orderWords(r.words, r.sentences);
  d.words = ordered.join('\n'); d.sentences = r.sentences.join('\n'); d.title ||= 'My Palace';
  screen('Check the Story', d.old ? home : newPalace, `<label for="title">Lesson title</label><input type="text" id="title" value="${esc(d.title)}">
    <label for="words">Words (story order)</label><textarea id="words">${esc(d.words)}</textarea>
    <label for="sentences">Story sentences</label><textarea id="sentences">${esc(d.sentences)}</textarea>
    <div class="row"><button id="reorder">Update Order</button></div>
    <h3>Scenes</h3><div id="scenes"></div>
    <div class="row"><button class="grow" id="copy">Copy Prompt</button><label class="btn grow">My Picture<input type="file" accept="image/*" id="pic" hidden></label></div>
    <textarea id="promptBox" readonly hidden></textarea>
    <div id="picBox"></div>
    <p class="muted">Without your own picture, a simple emoji picture is drawn for you.</p>
    <div class="row"><button class="primary grow" id="create">Create Palace</button></div>`);
  const scenes = () => {
    const { sentences } = readDraft(), words = orderWords(readDraft().words, sentences);
    const missing = words.filter(w => !findInStory(w, sentences));
    $('#scenes').innerHTML = sentences.map((s, i) => {
      const here = words.map((w, n) => [w, n]).filter(([w]) => findInStory(w, sentences)?.sentence === i);
      return `<div class="card"><small>Scene ${i + 1}</small><div>${highlight(s, words.map(text => ({ text })))}</div><small>${here.map(([w, n]) => `${n + 1}. ${esc(w)}`).join(' · ') || 'No new word'}</small></div>`;
    }).join('') + (missing.length ? `<div class="card"><b>Not found in the story</b> (added at the end): ${missing.map(esc).join(', ')}</div>` : '');
  };
  const picture = () => {
    $('#picBox').innerHTML = d.image ? `<img class="quizpic" src="${d.image}" alt="My picture"><div class="row"><button id="rmpic">Remove My Picture</button></div>` : '';
    on('#rmpic', () => { d.image = null; picture(); });
  };
  scenes(); picture();
  for (const id of ['title', 'words', 'sentences']) $('#' + id).oninput = e => (d[id] = e.target.value);
  on('#reorder', () => checkStory());
  on('#copy', async () => {
    const { sentences } = readDraft(), text = makePrompt(d.title, orderWords(readDraft().words, sentences), sentences);
    try { await navigator.clipboard.writeText(text); toast('Prompt copied.'); }
    catch { const box = $('#promptBox'); box.hidden = false; box.value = text; box.select(); toast('Please copy the text in the box.'); }
  });
  $('#pic').onchange = async e => { try { d.image = await fileToImage(e.target.files[0]); picture(); } catch { toast('Could not open that picture.'); } };
  on('#create', async () => {
    const x = readDraft();
    if (!x.words.some(s => s.trim()) || !x.sentences.length) return toast('Add at least one word and one sentence.');
    const lesson = buildLesson({ id: d.id, title: d.title, wordTexts: x.words, sentences: x.sentences, image: d.image, old: d.old });
    d.photos?.forEach(p => URL.revokeObjectURL(p.url));
    await saveLesson(lesson); draft = null; palace(lesson);
  });
}

/* ---------- Palace ---------- */
function palace(lesson) {
  current = lesson;
  let zoom = 1, pan = { x: 0, y: 0 }, hide = false, moving = false, suppress = false;
  const revealed = new Set();
  screen(lesson.title, home, `<div id="voiceBar" class="card"></div>
    <div id="viewport"><div id="stage"><img id="art" src="${esc(lesson.image)}" alt="Memory palace picture"><div id="spots"></div></div></div>
    <div class="row" id="zooms">${[1, 1.7, 2.5].map(z => `<button class="grow" data-z="${z}">x${z}</button>`).join('')}</div>
    <div class="row"><button class="grow" id="tour">Story Tour</button><button class="grow" id="hide">Hide Words</button><button class="grow" id="move">Move Words</button></div>
    <div class="row"><button class="primary grow" id="play">▶ Play</button><button class="grow" id="stop">■ Stop</button></div>
    <div class="row speeds">${[1, 2, 3, 4, 5].map(n => `<button data-s="${n}">x${n}</button>`).join('')}</div>
    <div id="story"></div><h3>All Words</h3><div id="all" class="row"></div>
    <div class="row"><button class="primary grow" id="quiz">Quiz &amp; Progress</button></div>`);
  const vp = $('#viewport'), stage = $('#stage');
  const apply = () => {
    pan.x = Math.min(0, Math.max(vp.clientWidth * (1 - zoom), pan.x));
    pan.y = Math.min(0, Math.max(vp.clientHeight * (1 - zoom), pan.y));
    stage.style.transform = `translate(${pan.x}px,${pan.y}px) scale(${zoom})`;
    vp.classList.toggle('zoomed', zoom > 1); vp.classList.toggle('moving', moving);
    $$('[data-z]').forEach(b => b.classList.toggle('on', +b.dataset.z === zoom));
  };
  const spotEl = id => $(`.spot[data-w="${CSS.escape(id)}"]`);
  const mark = id => { $$('.spot.now').forEach(e => e.classList.remove('now')); spotEl(id)?.classList.add('now'); };
  // Pan inside the picture only; the page itself does not jump.
  const focus = w => { if (zoom > 1) { pan = { x: vp.clientWidth / 2 - w.x * vp.clientWidth * zoom, y: vp.clientHeight / 2 - w.y * vp.clientHeight * zoom }; apply(); } };
  const paint = () => {
    $('#spots').innerHTML = lesson.words.map((w, i) => {
      const hidden = hide && !revealed.has(w.id), drawn = lesson.labelsInImage && w.box;
      const size = drawn ? `width:${w.box[0] * 100}%;height:${w.box[1] * 100}%;min-width:0;min-height:0;` : '';
      return `<button class="spot ${drawn ? 'drawn' : ''} ${drawn && hidden ? 'cover' : ''}" data-w="${esc(w.id)}" style="left:${w.x * 100}%;top:${w.y * 100}%;${size}" aria-label="${hidden ? 'Hidden word ' + (i + 1) : esc(w.text)}">${drawn ? (hidden ? '???' : '') : `<span>${lesson.labelsInImage ? '' : i + 1 + '. '}${hidden ? '???' : esc(w.text)}</span>`}</button>`;
    }).join('') + (hide ? (lesson.masks || []).map(([x, y, w, h]) => `<div class="mask" style="left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%"></div>`).join('') : '');
    $('#spots').classList.toggle('inpicture', lesson.labelsInImage);
    $$('.spot').forEach(bindSpot);
    $('#story').innerHTML = hide ? '<p class="muted">The story is hidden. Try to remember it!</p>' : lesson.sentences.map((s, i) => `<button class="sentence" data-n="${i}">${highlight(s, lesson.words)}</button>`).join('');
    $('#all').innerHTML = hide ? '<p class="muted">The word list is hidden.</p>' : [...lesson.words].sort((a, b) => a.text.localeCompare(b.text)).map(w => `<button data-all="${esc(w.id)}">${esc(w.text)}</button>`).join('');
    on('[data-n]', b => { stopAll(); b.classList.add('now'); Voice.say(lesson.sentences[+b.dataset.n], settings.speed).then(() => b.classList.remove('now')); });
    on('[data-all]', b => { const w = lesson.words.find(x => x.id === b.dataset.all); vp.scrollIntoView({ block: 'center' }); tapWord(w); focus(w); });
    $('#hide').classList.toggle('on', hide); $('#hide').textContent = hide ? 'Show Words' : 'Hide Words';
    $('#move').classList.toggle('on', moving); $('#move').textContent = moving ? 'Done Moving' : 'Move Words';
    apply();
  };
  function tapWord(w) {
    stopAll();
    if (hide && !revealed.has(w.id)) { revealed.add(w.id); paint(); }
    mark(w.id);
    const s = stat(lesson, w.id); s.heard++; lesson.stats[w.id] = s; saveLesson(lesson);
    Voice.say(w.text);
  }
  function bindSpot(el) {
    const w = lesson.words.find(x => x.id === el.dataset.w);
    el.onclick = () => { if (!suppress && !moving) tapWord(w); };
    el.onpointerdown = e => {
      if (!moving) return;
      e.stopPropagation(); el.setPointerCapture(e.pointerId);
      const start = { x: e.clientX, y: e.clientY, wx: w.x, wy: w.y };
      el.onpointermove = m => {
        const r = stage.getBoundingClientRect();
        w.x = Math.min(.97, Math.max(.03, start.wx + (m.clientX - start.x) / r.width));
        w.y = Math.min(.98, Math.max(.02, start.wy + (m.clientY - start.y) / r.height));
        el.style.left = w.x * 100 + '%'; el.style.top = w.y * 100 + '%';
      };
      el.onpointerup = el.onpointercancel = () => { el.onpointermove = null; saveLesson(lesson); };
    };
  }
  let dragStart = null;
  vp.onpointerdown = e => { suppress = false; dragStart = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }; };
  vp.onpointermove = e => {
    if (!dragStart) return;
    const dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y;
    if (Math.hypot(dx, dy) > 8) {
      suppress = true;
      if (zoom > 1) { if (!vp.hasPointerCapture(e.pointerId)) vp.setPointerCapture(e.pointerId); pan = { x: dragStart.px + dx, y: dragStart.py + dy }; apply(); }
    }
  };
  vp.onpointerup = vp.onpointercancel = () => { dragStart = null; setTimeout(() => (suppress = false), 50); };
  on('[data-z]', b => { const z = +b.dataset.z, cx = vp.clientWidth / 2, cy = vp.clientHeight / 2, k = z / zoom; pan = { x: cx - (cx - pan.x) * k, y: cy - (cy - pan.y) * k }; zoom = z; apply(); });
  const speeds = () => $$('[data-s]').forEach(b => b.classList.toggle('on', +b.dataset.s === settings.speed));
  on('[data-s]', b => { settings.speed = +b.dataset.s; saveSettings(); speeds(); Voice.player.playbackRate = Voice.player.defaultPlaybackRate = settings.speed; });
  const endTour = () => { const b = $('#tour'); if (b) { b.textContent = 'Story Tour'; b.classList.remove('on'); } };
  on('#tour', async b => {
    if (b.classList.contains('on')) { stopAll(); return endTour(); }
    stopAll(); const id = tour;
    b.classList.add('on'); b.textContent = 'Stop Tour';
    for (const w of lesson.words) {
      if (id !== tour) break;
      if (hide) revealed.delete(w.id);
      mark(w.id); focus(w);
      const ok = await Voice.say(w.text);
      if (!ok || id !== tour) break;
      await sleep(600);
    }
    if (id === tour) stopAll();
    if (id === tour - 1) endTour();
  });
  on('#play', async () => {
    stopAll(); endTour(); const id = tour;
    for (let i = 0; i < lesson.sentences.length && id === tour; i++) {
      $$('.sentence').forEach(e => e.classList.toggle('now', +e.dataset.n === i));
      if (!await Voice.say(lesson.sentences[i], settings.speed)) break;
    }
    if (id === tour) stopAll();
  });
  on('#stop', () => { stopAll(); endTour(); });
  vp.addEventListener('pointerdown', () => { if ($('#tour').classList.contains('on')) endTour(); });
  on('#hide', () => { stopAll(); endTour(); hide = !hide; revealed.clear(); paint(); });
  on('#move', () => { stopAll(); endTour(); moving = !moving; paint(); });
  on('#quiz', () => quizMenu(lesson));
  $('#art').onload = apply;
  paint(); speeds();
  Voice.prepare(lesson);
}

/* ---------- Quizzes ---------- */
const QUIZ = { picture: 'Picture Quiz', listening: 'Listening Quiz', spelling: 'Spelling Quiz', story: 'Story Quiz' };
function quizMenu(lesson) {
  const p = progressOf(lesson);
  const list = a => a.map(w => esc(w.text)).join(', ') || 'None';
  screen('Progress', () => palace(lesson), `<div class="card"><b>${esc(lesson.title)}</b><progress max="100" value="${p.percent}"></progress>
    <div>Total words: ${p.total}</div><div>Learned words: ${p.learned}</div><div>Accuracy: ${p.accuracy}%</div><div>Lesson progress: ${p.percent}%</div>
    <div>Wrong words: ${list(p.wrong)}</div><div>Needs review: ${list(p.review)}</div></div>
    ${Object.entries(QUIZ).map(([k, v]) => `<div class="row"><button class="primary grow" data-q="${k}">${v}</button></div>`).join('')}
    <div class="row"><button class="grow" data-q="review" ${p.review.length ? '' : 'disabled'}>Review Wrong Words (${p.review.length})</button></div>`);
  on('[data-q]', b => startQuiz(lesson, b.dataset.q));
}
async function cropPicture(lesson, w) {
  const img = new Image(); img.src = lesson.image; await img.decode();
  const c = document.createElement('canvas'); c.width = c.height = 360;
  const side = Math.min(img.width, img.height) * (lesson.auto ? .28 : .34);
  // The scene art sits above its label, so the crop is centered a little higher.
  const cx = w.x * img.width, cy = w.y * img.height - (lesson.auto ? img.height * .04 : lesson.labelsInImage ? side * .22 : 0);
  const sx = Math.max(0, Math.min(img.width - side, cx - side / 2)), sy = Math.max(0, Math.min(img.height - side, cy - side / 2));
  const g = c.getContext('2d'), k = 360 / side;
  g.drawImage(img, sx, sy, side, side, 0, 0, 360, 360);
  if (lesson.labelsInImage) {
    const labels = lesson.words.filter(o => o.box).map(o => [o.x - o.box[0] / 2, o.y - o.box[1] / 2, ...o.box]);
    g.fillStyle = '#fff';
    for (const [x, y, bw, bh] of [...labels, ...(lesson.masks || [])]) g.fillRect((x * img.width - sx) * k, (y * img.height - sy) * k, bw * img.width * k, bh * img.height * k);
  }
  return c.toDataURL('image/jpeg', .85);
}
function startQuiz(lesson, type) {
  let pool = type === 'review' ? progressOf(lesson).review : lesson.words;
  if (type === 'story') pool = pool.filter(w => findInStory(w.text, lesson.sentences));
  // A word that is not drawn in the picture has no scene to ask about.
  if (type === 'picture' && lesson.labelsInImage) pool = pool.filter(w => w.box);
  pool = shuffle(pool);
  if (!pool.length) return toast('There are no words for this quiz.');
  const title = type === 'review' ? 'Review Wrong Words' : QUIZ[type];
  let i = 0, score = 0;
  const question = async () => {
    if (i >= pool.length) {
      lesson.results.push({ type, score, total: pool.length, at: Date.now() }); saveLesson(lesson);
      screen(title, () => quizMenu(lesson), `<div class="card"><h2>Score: ${score}/${pool.length}</h2></div><button class="primary" id="done">Back to Progress</button>`);
      return on('#done', () => quizMenu(lesson));
    }
    const w = pool[i];
    const mode = type === 'review' ? (i % 2 && lesson.words.length > 1 ? 'listening' : 'spelling') : type;
    const at = mode === 'story' ? findInStory(w.text, lesson.sentences) : null;
    const choose = mode === 'picture' || mode === 'listening';
    const answer = at ? at.match : w.text;
    const choices = choose ? shuffle([w, ...shuffle(lesson.words.filter(x => x.id !== w.id)).slice(0, 3)]) : [];
    const pic = (mode === 'picture' || mode === 'spelling') && !(lesson.labelsInImage && !w.box) ? await cropPicture(lesson, w) : null;
    screen(title, () => quizMenu(lesson), `<p>Question ${i + 1} of ${pool.length}</p>
      ${pic ? `<img class="quizpic" src="${pic}" alt="Quiz scene">` : ''}
      ${mode === 'listening' || mode === 'spelling' ? '<div class="row"><button class="primary grow" id="listen">🔊 Listen</button></div>' : ''}
      ${mode === 'picture' ? '<p>Which word matches the center of the picture?</p>' : ''}
      ${at ? `<div class="card">${esc(lesson.sentences[at.sentence]).replace(esc(at.match), '_____')}</div>` : ''}
      ${choose ? `<div class="choices">${choices.map(c => `<button data-c="${esc(c.id)}">${esc(c.text)}</button>`).join('')}</div>`
        : '<form id="form"><input type="text" id="answer" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="Your answer" placeholder="Type the word"><div class="row"><button class="primary grow">Check</button></div></form>'}
      <div id="feedback" role="status"></div>`);
    on('#listen', () => Voice.say(w.text));
    if (mode === 'listening') Voice.say(w.text);
    let answered = false;
    const grade = ok => {
      answered = true;
      const s = stat(lesson, w.id); s.tries++; s.last = Date.now(); if (ok) { s.correct++; score++; } s.wrong = !ok; lesson.stats[w.id] = s; saveLesson(lesson);
      $('#feedback').innerHTML = `<div class="card ${ok ? 'right' : 'bad'}">${ok ? 'Correct!' : 'Not quite. The answer is <b>' + esc(answer) + '</b>.'}</div><button class="primary" id="nextq">Next</button>`;
      on('#nextq', () => { i++; question(); });
    };
    on('[data-c]', b => { if (answered) return; const ok = b.dataset.c === w.id; b.classList.add(ok ? 'right' : 'bad'); $(`[data-c="${CSS.escape(w.id)}"]`).classList.add('right'); grade(ok); });
    const form = $('#form');
    if (form) form.onsubmit = e => {
      e.preventDefault(); if (answered) return;
      const norm = s => s.toLowerCase().replace(/\s+/g, ' ').trim();
      if (!norm($('#answer').value)) return;
      grade(norm($('#answer').value) === norm(answer));
    };
  };
  question();
}

/* ---------- Settings, export, import ---------- */
function cleanLesson(l) {
  if (!l || typeof l.title !== 'string' || !Array.isArray(l.words) || !Array.isArray(l.sentences) || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$|^[\w-]+\.(webp|png|jpg)$/.test(l.image)) throw new Error('invalid');
  const num = (v, d = 0) => Number.isFinite(v) ? v : d;
  const words = l.words.map(w => { if (typeof w.text !== 'string') throw new Error('invalid'); return { id: String(w.id), text: w.text, x: num(w.x, .5), y: num(w.y, .5), box: Array.isArray(w.box) ? [num(w.box[0]), num(w.box[1])] : null }; });
  const stats = {};
  for (const w of words) { const s = l.stats?.[w.id]; if (s) stats[w.id] = { tries: num(s.tries), correct: num(s.correct), wrong: !!s.wrong, heard: num(s.heard), last: num(s.last) }; }
  return { id: String(l.id), title: l.title, words, sentences: l.sentences.map(String), image: l.image, auto: !!l.auto, labelsInImage: !!l.labelsInImage, stats,
    masks: (Array.isArray(l.masks) ? l.masks : []).map(m => [0, 1, 2, 3].map(i => num(m?.[i]))),
    results: (Array.isArray(l.results) ? l.results : []).map(r => ({ type: String(r.type), score: num(r.score), total: num(r.total), at: num(r.at) })), created: num(l.created, Date.now()) };
}
// Imported lessons never overwrite existing ones.
async function importData(text) {
  const data = JSON.parse(text);
  if (data.app !== 'word-palace' || !Array.isArray(data.lessons)) throw new Error('invalid');
  const incoming = data.lessons.map(cleanLesson);
  const ids = new Set((await allLessons()).map(l => l.id));
  for (const l of incoming) {
    if (ids.has(l.id)) { l.id = uid(); l.title += ' (imported)'; }
    ids.add(l.id);
    await tx(dataDB, 'lessons', 'readwrite', s => s.add(l));
  }
  return incoming.length;
}
const exportData = async () => JSON.stringify({ app: 'word-palace', version: 1, exportedAt: new Date().toISOString(), lessons: await allLessons() });
function settingsView() {
  screen('Settings', home, `<label for="voice">Voice (American English)</label><select id="voice">${Object.entries(VOICES).map(([k, v]) => `<option value="${k}" ${k === settings.voice ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <label for="speed">Story speed</label><select id="speed">${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${n === settings.speed ? 'selected' : ''}>x${n}</option>`).join('')}</select>
    <div class="row"><button id="test">Test Voice</button></div><div id="voiceBar"></div>
    <div class="card">Lessons and study history are saved only on this device, in this browser. Opening the same link on another device does <b>not</b> sync them. To move them, use Export Palace here and Import Palace on the other phone. Clearing browser data deletes your lessons.</div>
    <div class="row"><button class="primary grow" id="export">Export Palace</button><label class="btn grow">Import Palace<input type="file" accept=".json,application/json" id="import" hidden></label></div>
    <div class="card"><b>Add to Home Screen</b><br>Android Chrome: menu ⋮ → Add to Home screen.<br>iPhone Safari: Share → Add to Home Screen.<br>The first voice download needs the internet.</div>`);
  $('#voice').onchange = e => { Voice.stop(); settings.voice = e.target.value; saveSettings(); };
  $('#speed').onchange = e => { settings.speed = +e.target.value; saveSettings(); };
  on('#test', () => Voice.say('Welcome to your word palace.', settings.speed));
  on('#export', async () => {
    const url = URL.createObjectURL(new Blob([await exportData()], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `word-palace-${new Date().toISOString().slice(0, 10)}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
  $('#import').onchange = async e => {
    try { toast(`Imported ${await importData(await e.target.files[0].text())} lesson(s).`); } catch { toast('This file is not a Word Palace export.'); }
    e.target.value = '';
  };
}

(async function start() {
  try {
    dataDB = await openDB('wordpalace', 'lessons', { keyPath: 'id' });
    audioDB = await openDB('wordpalace-audio', 'clips');
    if (!localStorage.getItem('wordpalace-seeded')) { await addSample(); localStorage.setItem('wordpalace-seeded', '1'); }
    await home();
  } catch (e) {
    console.error(e);
    $('#app').textContent = 'Word Palace cannot use storage in this browser. Turn off private mode or open the link in Chrome or Safari.';
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn(e));
})();
