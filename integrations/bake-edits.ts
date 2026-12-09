/**
 * Bakes the edits saved from edit mode (public/edits/edits.json) into the built pages,
 * so the live site ships the final words and pictures with no script and no flash.
 *
 * - `astro build`: after the pages are written, every text block and image slot named in
 *   edits.json is replaced in the HTML, and the "Ask the archive" index gets the new text.
 * - `astro dev`: adds POST /__pa-edits so edit mode's "Save to project" button can write
 *   edits.json and its images straight into public/edits/ on your computer.
 *
 * Which element an edit belongs to is worked out by src/lib/edit-keys.ts, the same code
 * the browser uses. An edit whose original text has since changed in the source is skipped
 * and listed in the build log.
 */
import type { AstroIntegration } from 'astro';
import { parse, renderSync, ELEMENT_NODE, TEXT_NODE } from 'ultrahtml';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan, keyOrigin, INLINE, ALLOWED_ATTRS, type Adapter, type EditsFile, type EditEntry } from '../src/lib/edit-keys';

type Node = { type: number; name?: string; value?: string; attributes?: Record<string, string>; children?: Node[]; parent?: Node };

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', middot: '·', times: '×', copy: '©', reg: '®', deg: '°',
  rarr: '→', larr: '←', bull: '•', laquo: '«', raquo: '»', thinsp: '\u2009', ensp: '\u2002', emsp: '\u2003',
  hairsp: '\u200a', zwj: '\u200d', zwnj: '\u200c', shy: '\u00ad', prime: '′', Prime: '″', trade: '™', hearts: '♥', star: '☆',
};
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === '#') { const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(c) ? String.fromCodePoint(c) : m; }
  return NAMED[e.toLowerCase()] ?? m;
});

export const ad: Adapter<Node> = {
  kind: (n) => (n.type === ELEMENT_NODE ? 'el' : n.type === TEXT_NODE ? 'text' : 'other'),
  tag: (n) => (n.name ?? '').toLowerCase(),
  children: (n) => n.children ?? [],
  text: (n) => decode(n.value ?? ''),
  attr: (n, k) => { const v = n.attributes?.[k]; return v == null ? v : decode(v); },
};

const find = (n: Node, pred: (n: Node) => boolean): Node | undefined => {
  if (pred(n)) return n;
  for (const c of n.children ?? []) { const f = find(c, pred); if (f) return f; }
};

/** Keep inline tags and safe attributes only. */
const clean = (nodes: Node[]): Node[] => nodes.flatMap((n) => {
  if (n.type === TEXT_NODE) return [n];
  if (n.type !== ELEMENT_NODE) return [];
  const tag = (n.name ?? '').toLowerCase();
  const kids = clean(n.children ?? []);
  if (!INLINE.has(tag)) return kids;
  const attrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(n.attributes ?? {})) {
    if (!ALLOWED_ATTRS.test(k)) continue;
    if (k === 'href' && /^\s*(javascript|data|vbscript):/i.test(v)) continue;
    attrs[k] = v;
  }
  return [{ ...n, attributes: attrs, children: kids }];
});

const srcFor = (src: string, base: string) => (/^(https?:|data:|\/)/.test(src) ? src : base + src.replace(/^\.?\//, ''));

function bakePage(html: string, edits: Map<string, EditEntry>, base: string, used: Set<string>): string | null {
  const doc = parse(html) as Node;
  const meta = find(doc, (n) => n.name === 'meta' && n.attributes?.name === 'pa-page');
  const body = find(doc, (n) => n.name === 'body');
  const page = meta?.attributes?.content;
  if (!body || !page) return null;
  const found = scan(body, ad, page);
  let changed = false;
  for (const t of found.texts) {
    const e = edits.get(t.key);
    if (e?.kind !== 'text') continue;
    const kids = clean(((parse(e.html) as Node).children ?? []));
    kids.forEach((k) => { k.parent = t.node; });
    t.node.children = kids;
    t.node.attributes = { ...t.node.attributes, 'data-ek': t.key };
    used.add(t.key); changed = true;
  }
  for (const im of found.images) {
    const e = edits.get(im.key);
    if (e?.kind !== 'image') continue;
    const n = im.node;
    const a = { ...(n.attributes ?? {}) };
    const wasPh = n.name !== 'img';
    if (wasPh) {
      // an empty placeholder becomes the same <img> the Placeholder component renders
      delete a.role; delete a['aria-label'];
      a.class = (a.class ?? '').split(/\s+/).filter((c) => c && c !== 'ph' && !c.startsWith('ph--')).concat('ph-img').join(' ');
      a.loading = 'lazy'; a.decoding = 'async';
      n.name = 'img'; n.children = [];
    }
    delete a.srcset;
    a.src = srcFor(e.src, base);
    a.alt = e.alt ?? (wasPh ? im.label : a.alt ?? '');
    if (e.position) a.style = `${a.style ? a.style.replace(/;?\s*$/, ';') : ''}object-position:${e.position}`;
    a['data-ek'] = im.key; a['data-ek-label'] = im.label;
    n.attributes = a;
    used.add(im.key); changed = true;
  }
  return changed ? renderSync(doc as never) : null;
}

async function* htmlFiles(dir: string): AsyncGenerator<string> {
  for (const d of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) yield* htmlFiles(p);
    else if (d.name.endsWith('.html')) yield p;
  }
}

/** Swap edited sentences inside the Ask-the-archive index too (best effort). */
function patchStrings(v: unknown, swaps: [string, string][]): unknown {
  if (typeof v === 'string') return swaps.reduce((s, [a, b]) => (a && s.includes(a) ? s.split(a).join(b) : s), v);
  if (Array.isArray(v)) return v.map((x) => patchStrings(x, swaps));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, patchStrings(x, swaps)]));
  return v;
}

const readEdits = async (publicDir: string): Promise<EditsFile | null> => {
  try { return JSON.parse(await fs.readFile(path.join(publicDir, 'edits', 'edits.json'), 'utf8')); } catch { return null; }
};

export default function bakeEdits(): AstroIntegration {
  let publicDir = '';
  let base = '/';
  return {
    name: 'pa-bake-edits',
    hooks: {
      'astro:config:done': ({ config }) => {
        publicDir = fileURLToPath(config.publicDir);
        base = config.base.endsWith('/') ? config.base : `${config.base}/`;
      },
      'astro:server:setup': ({ server, logger }) => {
        server.middlewares.use('/__pa-edits', async (req, res) => {
          if (req.method !== 'POST') { res.statusCode = 405; return res.end(); }
          try {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { file: EditsFile; images: { name: string; data: string }[] };
            const dir = path.join(publicDir, 'edits');
            await fs.mkdir(dir, { recursive: true });
            for (const im of body.images ?? []) {
              if (!/^[\w.-]+\.(jpe?g|png|webp|gif)$/i.test(im.name)) continue;
              await fs.writeFile(path.join(dir, im.name), Buffer.from(im.data, 'base64'));
            }
            await fs.writeFile(path.join(dir, 'edits.json'), `${JSON.stringify(body.file, null, 2)}\n`);
            logger.info(`saved ${body.file.edits.length} edits to public/edits/`);
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ ok: true }));
          } catch (err) {
            res.statusCode = 400;
            res.end(JSON.stringify({ ok: false, error: String(err) }));
          }
        });
      },
      'astro:build:done': async ({ dir, logger }) => {
        const file = await readEdits(publicDir);
        if (!file?.edits?.length) return;
        const edits = new Map(file.edits.map((e) => [e.key, e]));
        const used = new Set<string>();
        const out = fileURLToPath(dir);
        let pages = 0;
        for await (const f of htmlFiles(out)) {
          const next = bakePage(await fs.readFile(f, 'utf8'), edits, base, used);
          if (next) { await fs.writeFile(f, next); pages++; }
        }
        const swaps = file.edits.filter((e): e is Extract<EditEntry, { kind: 'text' }> => e.kind === 'text' && used.has(e.key))
          .map((e) => [keyOrigin(e.key), e.text] as [string, string]).filter(([a, b]) => a.length > 3 && a !== b);
        const idx = path.join(out, 'ask-index.json');
        try {
          if (swaps.length) await fs.writeFile(idx, JSON.stringify(patchStrings(JSON.parse(await fs.readFile(idx, 'utf8')), swaps)));
        } catch { /* no index */ }
        logger.info(`baked ${used.size} of ${edits.size} edits into ${pages} pages`);
        const missed = [...edits.keys()].filter((k) => !used.has(k));
        if (missed.length) logger.warn(`${missed.length} edits no longer match anything (the original text changed or it is drawn by a script):\n  ${missed.map((k) => k.slice(0, 110)).join('\n  ')}`);
      },
    },
  };
}

