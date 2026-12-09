/**
 * Finds the editable text blocks and image slots on a page and gives each a stable key.
 *
 * Shared by the in-browser edit mode (src/scripts/editmode.ts) and the build step that bakes
 * saved edits into the HTML (integrations/bake-edits.ts), so both sides must agree exactly:
 * the rules below only look at tags, classes and text, never at CSS.
 *
 * A text block is the outermost element whose content is only text and inline tags.
 * Its key is `page|t|<its original text>|<nth time that text appears on the page>`.
 * An image slot is an <img> or an empty `.ph` placeholder, keyed `page|i|<alt or label>|<n>`.
 * Once an edit is baked, the element carries `data-ek` with its original key, so the key
 * survives the text or picture changing.
 */
export const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'i', 'ins', 'kbd',
  'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);
const SKIP = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'math', 'textarea', 'select', 'input', 'iframe',
  'canvas', 'video', 'audio', 'object', 'head', 'title', 'dialog-polyfill',
]);

export interface Adapter<N> {
  kind(n: N): 'el' | 'text' | 'other';
  tag(n: N): string;
  children(n: N): N[];
  text(n: N): string;
  attr(n: N, name: string): string | null | undefined;
}

export interface Found<N> { node: N; key: string; base: string }
export interface Scan<N> { texts: (Found<N> & { text: string })[]; images: (Found<N> & { label: string })[] }

export const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const basename = (src: string) => src.split(/[?#]/)[0].split('/').pop() || 'image';

export function scan<N>(root: N, ad: Adapter<N>, page: string): Scan<N> {
  const out: Scan<N> = { texts: [], images: [] };
  const counts = new Map<string, number>();
  const keyFor = (n: N, base: string) => {
    const ek = ad.attr(n, 'data-ek');
    const m = ek?.match(/^(.*)\|(\d+)$/);
    if (ek && m) {
      // a baked element keeps its original slot in the count
      counts.set(m[1], Math.max(counts.get(m[1]) ?? 0, Number(m[2])));
      return { key: ek, base: m[1] };
    }
    const k = (counts.get(base) ?? 0) + 1;
    counts.set(base, k);
    return { key: `${base}|${k}`, base };
  };
  const classes = (n: N) => (ad.attr(n, 'class') ?? '').split(/\s+/);
  const textOf = (n: N): string => {
    const k = ad.kind(n);
    if (k === 'text') return ad.text(n);
    if (k !== 'el') return '';
    return ad.children(n).map(textOf).join('');
  };
  const inlineOnly = (n: N): boolean => ad.children(n).every((c) => {
    const k = ad.kind(c);
    return k !== 'el' || (INLINE.has(ad.tag(c)) && ad.attr(c, 'data-noedit') == null && inlineOnly(c));
  });
  const walk = (n: N) => {
    for (const c of ad.children(n)) {
      if (ad.kind(c) !== 'el') continue;
      const tag = ad.tag(c);
      if (SKIP.has(tag) || ad.attr(c, 'data-noedit') != null) continue;
      const isPh = classes(c).includes('ph');
      if (tag === 'img' || isPh) {
        const label = isPh
          ? (ad.attr(c, 'aria-label') ?? '').replace(/^Placeholder: /, '') || 'photo'
          : ad.attr(c, 'data-ek-label') || ad.attr(c, 'alt') || basename(ad.attr(c, 'src') ?? '');
        out.images.push({ node: c, label, ...keyFor(c, `${page}|i|${label}`) });
        continue;
      }
      if (inlineOnly(c)) {
        const text = norm(textOf(c));
        if (text) out.texts.push({ node: c, text, ...keyFor(c, `${page}|t|${text}`) });
        continue;
      }
      walk(c);
    }
  };
  walk(root);
  return out;
}

/** The original text or label stored inside a key. */
export const keyOrigin = (key: string) => key.replace(/^[^|]*\|[ti]\|/, '').replace(/\|\d+$/, '');

/** Keep only inline tags and harmless attributes in edited HTML. */
export const ALLOWED_ATTRS = /^(class|href|title|lang|datetime|data-[\w-]+|aria-[\w-]+)$/;

/** The saved-edits file, `public/edits/edits.json`. */
export interface EditsFile {
  version: 1;
  updated?: string;
  edits: EditEntry[];
}
export type EditEntry =
  | { kind: 'text'; key: string; page: string; text: string; html: string }
  | { kind: 'image'; key: string; page: string; label: string; src: string; alt?: string; position?: string };
