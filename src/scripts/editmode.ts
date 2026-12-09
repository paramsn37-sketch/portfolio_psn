/**
 * Edit mode: Param's own tool for putting the final words and pictures into the site.
 *
 * Open any page with ?edit (it remembers; ?edit=0 turns it off). Then:
 * - click any text to retype it (Enter or click away to keep it, Esc to cancel);
 * - drop a picture on any image slot, or use its + button; ✥ moves and zooms it, × removes it;
 * - changes are kept in this browser until you save them into the project:
 *   "Save to project" when running `npm run dev`, otherwise "Export" downloads a zip whose
 *   `edits` folder goes into `public/` in the repo. The build then bakes them into the HTML
 *   (integrations/bake-edits.ts), so visitors get plain pages with no editor at all.
 *
 * Visitors never load this file: Base.astro imports it only when edit mode is switched on
 * (or under `npm run dev`, where it just shows the saved edits).
 */
import { scan, keyOrigin, INLINE, ALLOWED_ATTRS, type Adapter, type EditsFile, type EditEntry } from '@/lib/edit-keys';
import { zip, unzip } from '@/lib/zip';

type Frame = { x: number; y: number; z: number };
type TextRec = { kind: 'text'; key: string; page: string; text: string; html: string; revert?: boolean; at: number };
type ImgRec = { kind: 'image'; key: string; page: string; label: string; src: string | null; frame?: Frame; aspect?: number; revert?: boolean; at: number };
type Rec = TextRec | ImgRec;

const meta = (n: string) => document.querySelector<HTMLMetaElement>(`meta[name="${n}"]`)?.content;
const page = meta('pa-page') ?? location.pathname;
const base = new URL(meta('pa-base') ?? '/', location.href);
const DEV = import.meta.env.DEV;

/* ---------- storage: one IndexedDB record per changed text or picture ---------- */
const db = (): Promise<IDBDatabase> => new Promise((res, rej) => {
  const r = indexedDB.open('pa-edit', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('edits', { keyPath: 'key' });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async <T,>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) => {
  const d = await db();
  return new Promise<T>((res, rej) => { const q = fn(d.transaction('edits', mode).objectStore('edits')); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
};
const put = (r: Rec) => tx('readwrite', (s) => s.put(r)).then(changed, () => {});
const del = (k: string) => tx('readwrite', (s) => s.delete(k)).then(changed, () => {});
const all = () => tx<Rec[]>('readonly', (s) => s.getAll()).catch(() => [] as Rec[]);
const wipe = () => tx('readwrite', (s) => s.clear()).then(changed, () => {});
let onChange = () => {};
function changed() { onChange(); }

const loadBaked = async (): Promise<EditsFile> => {
  try {
    const r = await fetch(new URL('edits/edits.json', base), { cache: 'no-store' });
    if (r.ok) return await r.json();
  } catch { /* none yet */ }
  return { version: 1, edits: [] };
};

/* ---------- helpers ---------- */
const dom: Adapter<Node> = {
  kind: (n) => (n.nodeType === 1 ? 'el' : n.nodeType === 3 ? 'text' : 'other'),
  tag: (n) => (n as Element).localName,
  children: (n) => [...n.childNodes],
  text: (n) => n.nodeValue ?? '',
  attr: (n, k) => (n as Element).getAttribute(k),
};
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const sanitize = (html: string) => {
  const t = document.createElement('template');
  t.innerHTML = html;
  const walk = (n: Node) => {
    for (const c of [...n.childNodes]) {
      if (c.nodeType === 3) continue;
      if (c.nodeType !== 1) { c.remove(); continue; }
      const el = c as Element;
      walk(el);
      if (!INLINE.has(el.localName)) { el.replaceWith(...el.childNodes); continue; }
      for (const a of [...el.attributes]) {
        if (!ALLOWED_ATTRS.test(a.name) || (a.name === 'href' && /^\s*(javascript|data|vbscript):/i.test(a.value))) el.removeAttribute(a.name);
      }
    }
  };
  walk(t.content);
  return t.innerHTML;
};
const plain = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();
const resolve = (src: string) => (/^(https?:|data:|blob:)/.test(src) ? src : new URL(src.replace(/^\//, ''), /^\//.test(src) ? location.origin + '/' : base).href);
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0).toString(36); };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'image';

/** Shrink big photos so the store stays light. */
const shrink = (file: Blob): Promise<string> => new Promise((res, rej) => {
  const img = new Image();
  img.onload = () => {
    const k = Math.min(1, 2000 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(img.src);
    res(c.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.9));
  };
  img.onerror = rej;
  img.src = URL.createObjectURL(file);
});
const loadImg = (src: string) => new Promise<HTMLImageElement>((res, rej) => {
  const i = new Image();
  if (/^https?:/.test(src) && !src.startsWith(location.origin)) i.crossOrigin = 'anonymous';
  i.onload = () => res(i); i.onerror = rej; i.src = src;
});

/** Cut the picture to exactly what the slot shows, so the site needs no framing data. */
async function cropped(r: ImgRec): Promise<{ blob: Blob; ext: string } | null> {
  if (!r.src) return null;
  try {
    const img = await loadImg(r.src);
    const iw = img.naturalWidth, ih = img.naturalHeight;
    const f = r.frame ?? { x: 50, y: 50, z: 1 };
    const aspect = r.aspect || iw / ih;
    const cover = Math.max(aspect / iw, 1 / ih);
    const vw = Math.min(iw, aspect / (cover * f.z)), vh = Math.min(ih, 1 / (cover * f.z));
    const left = (f.x / 100) * (iw - vw), top = (f.y / 100) * (ih - vh);
    const k = Math.min(1, 1800 / Math.max(vw, vh));
    const c = document.createElement('canvas');
    c.width = Math.round(vw * k); c.height = Math.round(vh * k);
    c.getContext('2d')!.drawImage(img, left, top, vw, vh, 0, 0, c.width, c.height);
    const png = r.src.startsWith('data:image/png');
    const blob = await new Promise<Blob | null>((res) => c.toBlob(res, png ? 'image/png' : 'image/jpeg', 0.86));
    return blob ? { blob, ext: png ? 'png' : 'jpg' } : null;
  } catch { return null; }
}

/** Everything saved so far (in the project and in this browser), as files for the repo. */
async function bundle() {
  const baked = await loadBaked();
  const map = new Map<string, EditEntry>(baked.edits.map((e) => [e.key, e]));
  const images: { name: string; blob: Blob }[] = [];
  const recs = await all();
  for (const r of recs) {
    if (r.revert) { map.delete(r.key); continue; }
    if (r.kind === 'text') { map.set(r.key, { kind: 'text', key: r.key, page: r.page, text: r.text, html: r.html }); continue; }
    if (!r.src) { map.delete(r.key); continue; }
    const c = await cropped(r);
    if (c) {
      const name = `${slug(r.label)}-${hash(r.key + r.src.length + r.at)}.${c.ext}`;
      images.push({ name, blob: c.blob });
      map.set(r.key, { kind: 'image', key: r.key, page: r.page, label: r.label, src: `edits/${name}` });
    } else {
      // a picture from another site that can't be copied: link to it, keep the framing
      const f = r.frame ?? { x: 50, y: 50, z: 1 };
      map.set(r.key, { kind: 'image', key: r.key, page: r.page, label: r.label, src: r.src, position: `${f.x.toFixed(1)}% ${f.y.toFixed(1)}%` });
    }
  }
  const file: EditsFile = { version: 1, updated: new Date().toISOString(), edits: [...map.values()].sort((a, b) => a.key.localeCompare(b.key)) };
  return { file, images, count: recs.length };
}

const b64 = async (b: Blob) => {
  const u = new Uint8Array(await b.arrayBuffer());
  let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
/** Save a file: through the claude.ai preview's downloads capability when present, else a plain link. */
type Saver = { save(r: { filename: string; data: Blob }): Promise<unknown> };
const host = (window as unknown as { claude?: { use(n: string): Promise<unknown> } }).claude;
const saver: Promise<Saver | null> = host?.use ? host.use('downloads').then((d) => d as Saver | null, () => null) : Promise.resolve(null);
const download = async (blob: Blob, name: string) => {
  const s = await Promise.race([saver, new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
  if (s) { await s.save({ filename: name, data: blob }); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
};

const README = `Edits for the portfolio, made in edit mode.

To make them permanent:
  copy this "edits" folder into the repo's "public" folder (replace edits.json if asked),
  commit, and push. The next build writes the new text and pictures into the pages.

On GitHub's website: open the repo, go into "public", Add file > Upload files,
drag this whole "edits" folder in, and commit.

Or just send this zip to Claude in the portfolio project.
`;

/* ---------- the editor ---------- */
const CSS = `
html.ed-text [data-ed-t] { cursor: text; border-radius: 2px; transition: outline-color .15s, background-color .15s; outline: 1px dashed transparent; outline-offset: 2px; }
html.ed-text [data-ed-t]:hover { outline-color: rgb(231 163 62 / .9); }
html.ed-text [data-ed-t][data-ed-mark] { outline: 1px solid rgb(231 163 62 / .55); }
html.ed-text [data-ed-t]:focus { outline: 2px solid #e7a33e; background-color: rgb(231 163 62 / .12); }
.ed-slot { position: relative; outline: 2px dashed transparent; outline-offset: -2px; transition: outline-color .2s; }
html.ed-on .ed-slot:hover, .ed-slot.ed-over { outline-color: #e7a33e !important; }
.ed-slot.ed-over::after { content: 'Drop to use'; position: absolute; inset: 0; display: grid; place-items: center; background: rgb(231 163 62 / .35); color: #1a120a; font: 600 12px/1 ui-monospace, monospace; letter-spacing: .08em; text-transform: uppercase; z-index: 5; pointer-events: none; }
.ph.ed-filled { background-repeat: no-repeat !important; }
.ph.ed-filled > *, .ph.ed-filled::before { visibility: hidden; }
.ed-slot.ed-gone { opacity: .35; }
.ed-slot.ed-adjust { outline: 2px solid #e7a33e !important; cursor: grab; touch-action: none; }
.ed-slot.ed-adjust:active { cursor: grabbing; }
.ed-imgbar { position: fixed; z-index: 2001; display: none; gap: 4px; }
.ed-imgbar button, .ed-float button { all: unset; cursor: pointer; min-width: 26px; height: 26px; padding: 0 2px; box-sizing: border-box; display: grid; place-items: center; border-radius: 999px; background: #1a120a; color: #f3e6cc; font: 600 14px/1 system-ui; box-shadow: 0 2px 6px rgb(0 0 0 / .4); }
.ed-imgbar button:hover, .ed-imgbar button.is-on, .ed-float button:hover { background: #e7a33e; color: #1a120a; }
.ed-tip { position: absolute; right: 0; top: calc(100% + 6px); padding: 5px 9px; border-radius: 999px; background: #1a120a; color: #f3e6cc; font: 500 11px/1.2 ui-monospace, monospace; white-space: nowrap; pointer-events: none; }
.ed-float { position: absolute; z-index: 2001; display: none; gap: 4px; }
.ed-float button, .ed-imgbar button { padding: 0 10px; font: 500 11px/1 ui-monospace, monospace; }
.ed-pill { position: fixed; left: 12px; bottom: 12px; z-index: 2000; display: flex; flex-wrap: wrap; gap: 4px; align-items: center; max-width: calc(100vw - 24px); padding: 5px; border-radius: 18px; background: #1a120a; color: #f3e6cc; font: 500 12px/1 ui-monospace, monospace; box-shadow: 0 6px 20px rgb(0 0 0 / .35); }
.ed-pill > b { padding: 0 6px 0 8px; font-weight: 600; color: #e7a33e; }
.ed-pill button, .ed-pill label { all: unset; cursor: pointer; padding: 7px 10px; border-radius: 999px; background: rgb(255 255 255 / .09); white-space: nowrap; }
.ed-pill button:hover, .ed-pill label:hover, .ed-pill button.is-on { background: #e7a33e; color: #1a120a; }
.ed-pill [data-ed-count] { padding: 0 6px; opacity: .8; }
.ed-pill.is-min > :not([data-ed-min]):not(b) { display: none; }
.ed-pill [hidden] { display: none !important; }
.ed-toast { position: fixed; left: 12px; bottom: 64px; z-index: 2000; max-width: min(420px, calc(100vw - 24px)); padding: 10px 12px; border-radius: 10px; background: #f3e6cc; color: #1a120a; font: 500 12px/1.45 ui-monospace, monospace; box-shadow: 0 6px 20px rgb(0 0 0 / .3); }
`;

export async function start(editing: boolean) {
  const found = scan(document.body, dom, page);
  const baked = await loadBaked();
  const bakedMap = new Map(baked.edits.map((e) => [e.key, e]));

  // 1. what the repo holds: in a built site this is already in the HTML; under `npm run dev` apply it now
  for (const t of found.texts) {
    const e = bakedMap.get(t.key);
    const el = t.node as HTMLElement;
    if (e?.kind === 'text' && !el.hasAttribute('data-ek')) el.innerHTML = sanitize(e.html);
  }
  for (const im of found.images) {
    const e = bakedMap.get(im.key);
    const el = im.node as HTMLElement;
    if (e?.kind !== 'image' || el.hasAttribute('data-ek')) continue;
    const src = resolve(e.src);
    if (el instanceof HTMLImageElement) { el.removeAttribute('srcset'); el.src = src; if (e.position) el.style.objectPosition = e.position; }
    else { el.style.backgroundImage = `url("${src}")`; el.style.backgroundSize = 'cover'; el.style.backgroundPosition = e.position ?? 'center'; el.classList.add('ed-filled'); }
  }
  if (!editing) return;

  document.head.append(Object.assign(document.createElement('style'), { textContent: CSS }));
  const root = document.documentElement;
  root.classList.add('ed-on');
  const toast = (msg: string, ms = 6000) => {
    const t = Object.assign(document.createElement('div'), { className: 'ed-toast', textContent: msg });
    t.dataset.noedit = '';
    document.body.append(t);
    setTimeout(() => t.remove(), ms);
  };
  const saved = new Map((await all()).map((r) => [r.key, r]));

  /* ----- text ----- */
  const plainOnly = (() => { const d = document.createElement('div'); try { d.contentEditable = 'plaintext-only'; return d.contentEditable === 'plaintext-only'; } catch { return false; } })();
  const texts = found.texts.map((t) => {
    const el = t.node as HTMLElement;
    const repo = el.innerHTML;
    // the very first wording, for "Original": in dev it's on the page; once baked, only its text is known
    const orig = bakedMap.has(t.key) ? (el.hasAttribute('data-ek') ? esc(keyOrigin(t.key)) : null) : repo;
    el.dataset.edT = t.key;
    const r = saved.get(t.key);
    if (r?.kind === 'text') {
      if (r.revert) el.innerHTML = orig ?? esc(keyOrigin(t.key));
      else el.innerHTML = sanitize(r.html);
      el.dataset.edMark = '';
    }
    return { el, key: t.key, repo, orig: orig ?? esc(keyOrigin(t.key)), baked: bakedMap.has(t.key) };
  });
  const byEl = new Map(texts.map((t) => [t.el, t]));
  let textOn = (() => { try { return localStorage.getItem('pa:edit:text') !== '0'; } catch { return true; } })();
  const setTextOn = (on: boolean) => {
    textOn = on;
    try { localStorage.setItem('pa:edit:text', on ? '1' : '0'); } catch { /* */ }
    root.classList.toggle('ed-text', on);
    for (const t of texts) {
      if (on) { t.el.contentEditable = plainOnly ? 'plaintext-only' : 'true'; t.el.spellcheck = true; }
      else t.el.removeAttribute('contenteditable');
    }
  };

  // a small floating "back to original" button for the text being edited
  const float = document.createElement('div');
  float.className = 'ed-float'; float.dataset.noedit = '';
  float.innerHTML = '<button type="button" data-ed-reset title="Put the original wording back">↺ original</button>';
  document.body.append(float);
  let active: (typeof texts)[number] | null = null;
  let before = '';
  const place = () => {
    if (!active) { float.style.display = 'none'; return; }
    const r = active.el.getBoundingClientRect();
    float.style.display = active.el.innerHTML !== active.orig || active.baked ? 'flex' : 'none';
    float.style.left = `${Math.max(4, r.left + scrollX)}px`;
    float.style.top = `${Math.max(4, r.top + scrollY - 32)}px`;
  };
  const commit = (t: (typeof texts)[number]) => {
    const html = t.el.innerHTML;
    if (html === t.repo) { del(t.key); delete t.el.dataset.edMark; return; }
    put({ kind: 'text', key: t.key, page, text: plain(t.el), html: sanitize(html), at: Date.now() });
    t.el.dataset.edMark = '';
  };
  document.addEventListener('focusin', (e) => {
    const t = byEl.get(e.target as HTMLElement);
    if (!t || !textOn) return;
    active = t; before = t.el.innerHTML; place();
  });
  document.addEventListener('focusout', (e) => {
    const t = byEl.get(e.target as HTMLElement);
    if (!t) return;
    if (t.el.innerHTML !== before) commit(t);
    setTimeout(() => { if (active === t && document.activeElement !== t.el) { active = null; place(); } }, 150);
  });
  document.addEventListener('keydown', (e) => {
    const t = byEl.get(e.target as HTMLElement);
    if (!t || !textOn) return;
    if (e.key === 'Enter') { e.preventDefault(); t.el.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); t.el.innerHTML = before; t.el.blur(); }
    else if (e.key === ' ') e.stopPropagation(); // don't let a space press a button or flip a card
  }, true);
  document.addEventListener('paste', (e) => {
    const t = byEl.get(e.target as HTMLElement) ?? byEl.get((e.target as HTMLElement)?.closest?.('[data-ed-t]') as HTMLElement);
    if (!t || plainOnly) return;
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData?.getData('text/plain') ?? '');
  });
  // while text editing is on, clicking text edits it instead of following the link or button it sits in
  addEventListener('click', (e) => {
    if (!textOn || e.metaKey || e.ctrlKey) return;
    if ((e.target as Element)?.closest?.('[data-ed-t]')) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  float.addEventListener('pointerdown', (e) => e.preventDefault());
  float.querySelector('[data-ed-reset]')!.addEventListener('click', () => {
    const t = active;
    if (!t) return;
    t.el.innerHTML = t.orig;
    if (t.baked) { put({ kind: 'text', key: t.key, page, text: plain(t.el), html: t.orig, revert: true, at: Date.now() }); t.el.dataset.edMark = ''; }
    else { del(t.key); delete t.el.dataset.edMark; }
    before = t.el.innerHTML;
    t.el.blur();
  });
  addEventListener('scroll', place, { passive: true });
  addEventListener('resize', place);
  document.addEventListener('input', place);
  setTextOn(textOn);

  /* ----- pictures ----- */
  const state = new WeakMap<HTMLElement, { src: string | null; iw: number; ih: number; f: Frame; aspect?: number }>();
  const dims = (src: string) => new Promise<[number, number]>((res) => { const i = new Image(); i.onload = () => res([i.naturalWidth, i.naturalHeight]); i.onerror = () => res([1, 1]); i.src = src; });
  const render = (el: HTMLElement) => {
    const st = state.get(el);
    if (!st) return;
    const { x, y, z } = st.f;
    const W = el.clientWidth, H = el.clientHeight;
    if (W > 0 && H > 0) st.aspect = W / H;
    if (el instanceof HTMLImageElement) {
      // zoom with scale, and clip back to the slot's own box (clip-path applies before the scale)
      const k = 1 - 1 / z;
      Object.assign(el.style, {
        objectFit: 'cover', objectPosition: `${x}% ${y}%`, transformOrigin: `${x}% ${y}%`, scale: String(z),
        clipPath: z > 1 ? `inset(${y * k}% ${(100 - x) * k}% ${(100 - y) * k}% ${x * k}%)` : '',
      });
    } else if (st.src) {
      const cover = Math.max((W || 1) / st.iw, (H || 1) / st.ih);
      el.style.backgroundSize = `${((st.iw * cover * z) / (W || 1)) * 100}% auto`;
      el.style.backgroundPosition = `${x}% ${y}%`;
    }
  };
  const apply = async (el: HTMLElement, src: string | null, f?: Frame) => {
    if (el instanceof HTMLImageElement) {
      if (!el.dataset.edOrig) el.dataset.edOrig = el.currentSrc || el.src;
      el.removeAttribute('srcset');
      el.src = src ?? el.dataset.edOrig;
      if (!src && !f) Object.assign(el.style, { objectPosition: '', transformOrigin: '', scale: '', clipPath: '' });
    } else {
      if (el.dataset.edOrig === undefined) el.dataset.edOrig = el.style.backgroundImage;
      el.style.backgroundImage = src ? `url("${src}")` : el.dataset.edOrig;
      el.classList.toggle('ed-filled', !!src || !!el.dataset.edOrig);
      if (!src) { el.style.backgroundSize = el.dataset.edOrig ? 'cover' : ''; el.style.backgroundPosition = ''; }
    }
    const [iw, ih] = await dims(src ?? (el instanceof HTMLImageElement ? el.src : ''));
    state.set(el, { src, iw, ih, f: f ?? { x: 50, y: 50, z: 1 } });
    if (src || f) render(el);
  };
  const slots: HTMLElement[] = [];
  addEventListener('resize', () => slots.forEach(render));
  const pick = (accept: string): Promise<File | undefined> => new Promise((res) => {
    const i = document.createElement('input');
    i.type = 'file'; i.accept = accept;
    i.onchange = () => res(i.files?.[0]);
    i.click();
  });

  /* one floating toolbar for whichever picture the pointer is on (never hidden under stickers or clipped) */
  type Slot = { host: HTMLElement; adjust: () => void; choose: () => void; remove: () => void };
  const bar = document.createElement('div');
  bar.className = 'ed-imgbar'; bar.dataset.noedit = '';
  bar.innerHTML = '<button type="button" data-a="add" title="Choose a photo">+ photo</button><button type="button" data-a="adj" title="Move / zoom the photo">✥ frame</button><button type="button" data-a="rm" title="Remove the photo">×</button>';
  document.body.append(bar);
  const tip = document.createElement('span');
  tip.className = 'ed-tip';
  tip.textContent = 'drag to move · scroll or pinch to zoom · double-click to reset';
  let cur: Slot | null = null;
  let hideT = 0;
  const placeBar = () => {
    if (!cur) return;
    const r = cur.host.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || r.width < 2) { bar.style.display = 'none'; return; }
    bar.style.display = 'flex';
    bar.style.left = `${Math.min(innerWidth - bar.offsetWidth - 6, Math.max(6, r.right - bar.offsetWidth - 6))}px`;
    bar.style.top = `${Math.min(innerHeight - 40, Math.max(6, r.top + 6))}px`;
  };
  const showBar = (s: Slot) => { clearTimeout(hideT); cur = s; placeBar(); };
  const hideBarSoon = () => { clearTimeout(hideT); hideT = window.setTimeout(() => { if (!cur?.host.classList.contains('ed-adjust')) { bar.style.display = 'none'; cur = null; } }, 350); };
  bar.addEventListener('pointerenter', () => clearTimeout(hideT));
  bar.addEventListener('pointerleave', hideBarSoon);
  bar.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest('button')?.dataset.a;
    if (!a || !cur) return;
    e.preventDefault(); e.stopPropagation();
    if (a === 'add') cur.choose(); else if (a === 'adj') cur.adjust(); else cur.remove();
  });
  addEventListener('scroll', placeBar, { passive: true });

  for (const im of found.images) {
    const el = im.node as HTMLElement;
    const { key, label } = im;
    const isBaked = bakedMap.has(key);
    el.dataset.edI = key;
    slots.push(el);
    const host = el;
    host.classList.add('ed-slot');
    host.addEventListener('pointerenter', () => showBar(ctl));
    host.addEventListener('pointerleave', hideBarSoon);
    const record = (src: string | null, extra: Partial<ImgRec> = {}) => {
      const st = state.get(el);
      return { kind: 'image' as const, key, page, label, src, frame: st?.f, aspect: st?.aspect, at: Date.now(), ...extra };
    };
    const set = async (src: string | null) => {
      host.classList.remove('ed-gone');
      if (src) { await apply(el, src); put(record(src)); return; }
      await apply(el, null);
      if (isBaked) { host.classList.add('ed-gone'); put(record(null, { revert: true })); }
      else del(key);
    };

    /* move and zoom the photo inside its frame */
    let adjusting = false;
    const stopAdjust = () => {
      adjusting = false; host.classList.remove('ed-adjust'); bar.querySelector('[data-a=adj]')!.classList.remove('is-on'); tip.remove();
      const st = state.get(el);
      if (!st) return;
      const src = st.src ?? (el instanceof HTMLImageElement ? el.src : null);
      if (src) put(record(src));
    };
    const toggleAdjust = async () => {
      if (adjusting) return stopAdjust();
      if (!state.get(el)) await apply(el, null);
      if (!(el instanceof HTMLImageElement) && !state.get(el)?.src) return toast('Add a photo first, then move and zoom it.', 3000);
      adjusting = true; host.classList.add('ed-adjust'); bar.querySelector('[data-a=adj]')!.classList.add('is-on'); bar.append(tip);
    };
    document.addEventListener('pointerdown', (e) => { if (adjusting && !host.contains(e.target as Node) && !bar.contains(e.target as Node)) stopAdjust(); });
    const pts = new Map<number, { x: number; y: number }>();
    let pinch = 0;
    const clampF = (f: Frame) => { f.x = Math.min(100, Math.max(0, f.x)); f.y = Math.min(100, Math.max(0, f.y)); f.z = Math.min(5, Math.max(1, f.z)); };
    host.addEventListener('pointerdown', (e) => {
      if (!adjusting) return;
      e.preventDefault(); e.stopPropagation();
      host.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); }
    }, true);
    host.addEventListener('pointermove', (e) => {
      const p0 = pts.get(e.pointerId);
      const st = state.get(el);
      if (!adjusting || !p0 || !st) return;
      e.preventDefault();
      if (pts.size === 2) {
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const [a, b] = [...pts.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch) st.f.z *= d / pinch; pinch = d;
      } else {
        const W = el.clientWidth || 1, H = el.clientHeight || 1;
        const cover = Math.max(W / st.iw, H / st.ih);
        const rw = st.iw * cover * st.f.z, rh = st.ih * cover * st.f.z;
        if (rw > W + 1) st.f.x -= ((e.clientX - p0.x) / (rw - W)) * 100;
        if (rh > H + 1) st.f.y -= ((e.clientY - p0.y) / (rh - H)) * 100;
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      clampF(st.f); render(el);
    });
    const lift = (e: PointerEvent) => { pts.delete(e.pointerId); pinch = 0; };
    host.addEventListener('pointerup', lift);
    host.addEventListener('pointercancel', lift);
    host.addEventListener('wheel', (e) => {
      const st = state.get(el);
      if (!adjusting || !st) return;
      e.preventDefault();
      st.f.z *= 1 - e.deltaY * 0.0015; clampF(st.f); render(el);
    }, { passive: false });
    host.addEventListener('dblclick', (e) => { const st = state.get(el); if (!adjusting || !st) return; e.preventDefault(); st.f = { x: 50, y: 50, z: 1 }; render(el); });
    host.addEventListener('click', (e) => { if (adjusting) { e.preventDefault(); e.stopPropagation(); } }, true);

    const ctl: Slot = {
      host,
      adjust: toggleAdjust,
      choose: async () => { const f = await pick('image/*'); if (f) set(await shrink(f)); },
      remove: () => set(null),
    };
    host.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); host.classList.add('ed-over'); });
    host.addEventListener('dragleave', () => host.classList.remove('ed-over'));
    host.addEventListener('drop', async (e) => {
      e.preventDefault(); e.stopPropagation();
      host.classList.remove('ed-over');
      const f = [...(e.dataTransfer?.files ?? [])].find((x) => x.type.startsWith('image/'));
      if (f) return set(await shrink(f));
      const u = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain');
      if (u && /^https?:/.test(u.trim())) set(u.trim());
    });

    const r = saved.get(key);
    if (r?.kind === 'image') {
      if (r.revert || !r.src) { host.classList.toggle('ed-gone', !!r.revert); }
      else apply(el, r.src, r.frame);
    }
  }
  // stop a stray drop from navigating away to the image
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => e.preventDefault());

  /* ----- the control pill ----- */
  const pill = document.createElement('div');
  pill.className = 'ed-pill'; pill.dataset.noedit = '';
  pill.innerHTML = `
    <b>✎ Edit</b>
    <button type="button" data-ed-text title="Click text to retype it. Turn off to use links and buttons normally.">Text</button>
    <span data-ed-count></span>
    <button type="button" data-ed-save ${DEV ? '' : 'hidden'} title="Write all changes into public/edits/ in your project">Save to project</button>
    <button type="button" data-ed-export title="Download a zip of every change, ready to put in the repo">Export</button>
    <button type="button" data-ed-import title="Load a zip or edits.json exported earlier">Import</button>
    <button type="button" data-ed-clear title="Forget every change kept in this browser">Clear</button>
    <button type="button" data-ed-off title="Leave edit mode (your changes stay saved)">Exit</button>
    <button type="button" data-ed-min title="Hide this bar" aria-label="Hide or show the edit bar">–</button>`;
  document.body.append(pill);
  const $ = <T extends HTMLElement>(s: string) => pill.querySelector<T>(s)!;
  const textBtn = $('[data-ed-text]');
  const syncText = () => { textBtn.classList.toggle('is-on', textOn); textBtn.textContent = textOn ? 'Text: on' : 'Text: off'; };
  syncText();
  textBtn.addEventListener('click', () => { setTextOn(!textOn); syncText(); });
  onChange = async () => {
    const n = (await all()).length;
    $('[data-ed-count]').textContent = n ? `${n} unsaved` : 'all saved';
  };
  onChange();
  $('[data-ed-min]').addEventListener('click', () => { pill.classList.toggle('is-min'); $('[data-ed-min]').textContent = pill.classList.contains('is-min') ? '+' : '–'; });

  $('[data-ed-export]').addEventListener('click', async () => {
    document.activeElement instanceof HTMLElement && document.activeElement.blur();
    const { file, images, count } = await bundle();
    const enc = new TextEncoder();
    const entries = [
      { name: 'edits/edits.json', data: enc.encode(`${JSON.stringify(file, null, 2)}\n`) },
      { name: 'edits/README.txt', data: enc.encode(README) },
      ...(await Promise.all(images.map(async (i) => ({ name: `edits/${i.name}`, data: new Uint8Array(await i.blob.arrayBuffer()) })))),
    ];
    try { await download(zip(entries), `portfolio-edits-${new Date().toISOString().slice(0, 10)}.zip`); }
    catch (err) { return toast(`The download didn't go through (${(err as { code?: string }).code ?? 'blocked'}). Your changes are still kept here.`); }
    toast(`Exported ${file.edits.length} edits (${count} new). Put the zip's "edits" folder into the repo's public/ folder, or send the zip to Claude.`);
  });

  $('[data-ed-save]').addEventListener('click', async () => {
    document.activeElement instanceof HTMLElement && document.activeElement.blur();
    const { file, images } = await bundle();
    const res = await fetch('/__pa-edits', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file, images: await Promise.all(images.map(async (i) => ({ name: i.name, data: await b64(i.blob) }))) }),
    }).catch(() => null);
    if (!res?.ok) return toast('Could not save into the project. Is `npm run dev` still running? Your changes are still kept here.');
    await wipe();
    toast(`Saved ${file.edits.length} edits into public/edits/. Commit that folder to keep them.`);
    setTimeout(() => location.reload(), 900);
  });

  $('[data-ed-import]').addEventListener('click', async () => {
    const f = await pick('.zip,.json,application/zip,application/json');
    if (!f) return;
    try {
      let json: EditsFile;
      const files = new Map<string, Uint8Array>();
      if (/\.json$/i.test(f.name)) json = JSON.parse(await f.text());
      else {
        const entries = await unzip(await f.arrayBuffer());
        const j = entries.find((e) => /(^|\/)edits\.json$/.test(e.name));
        if (!j) throw new Error('no edits.json in the zip');
        json = JSON.parse(new TextDecoder().decode(j.data));
        entries.forEach((e) => files.set(e.name.split('/').pop()!, e.data));
      }
      let n = 0;
      for (const e of json.edits ?? []) {
        if (e.kind === 'text') { await put({ kind: 'text', key: e.key, page: e.page, text: e.text, html: e.html, at: Date.now() }); n++; continue; }
        const name = e.src.split('/').pop()!;
        const data = files.get(name);
        const src = data
          ? await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(new Blob([data as BlobPart], { type: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg' })); })
          : resolve(e.src);
        await put({ kind: 'image', key: e.key, page: e.page, label: e.label, src, at: Date.now() });
        n++;
      }
      toast(`Imported ${n} edits. Reloading…`, 2000);
      setTimeout(() => location.reload(), 900);
    } catch (err) {
      toast(`Couldn't read that file (${(err as Error).message}).`);
    }
  });

  const clear = $('[data-ed-clear]');
  let armed = 0;
  clear.addEventListener('click', async () => {
    // two clicks to clear (confirm() is blocked in some embedded previews)
    if (!armed) { clear.textContent = 'Sure? Click again'; armed = window.setTimeout(() => { armed = 0; clear.textContent = 'Clear'; }, 3000); return; }
    clearTimeout(armed); armed = 0;
    await wipe();
    location.reload();
  });
  $('[data-ed-off]').addEventListener('click', () => {
    try { localStorage.removeItem('pa:edit'); } catch { /* */ }
    const u = new URL(location.href); u.searchParams.delete('edit'); u.searchParams.delete('try');
    location.href = u.href;
  });
}
