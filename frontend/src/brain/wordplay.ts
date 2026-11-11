/**
 * Lyrics intelligence: finds lyrical hand-offs between two songs from REAL transcribed words
 * (word-level timestamps + recogniser confidence). Nothing here invents words: every link points
 * at words that the transcription placed at a time in the audio, and links built on low-confidence
 * words are rejected.
 *
 * Link kinds
 *  phrase   - the end of a line in A matches the start of a line in B (2+ words)        strongest
 *  exact    - A's line ends on a content word, B's line starts on the same word
 *  repeat   - A keeps repeating a word near the exit and B's opening line uses it
 *  theme    - A's last line and B's opening line share a theme (money, night, love, ...)  creative+
 *  response - A's line is a question / call, B's line answers it                         creative+
 */
import type { Lyrics, Word, WordplayMode } from './types';

export type LinkKind = 'phrase' | 'exact' | 'repeat' | 'theme' | 'response';
export interface WordLink {
  kind: LinkKind;
  /** A's words, the last one is the hand-off word */
  out: Word[];
  /** B's words, the first one is where B's line starts */
  inn: Word[];
  /** the B word the ear connects to A (may be inside `inn`) */
  landing: Word;
  confidence: number;
  quality: number;
  text: string;
}

const STOP = new Set(('a an the and or but so to of in on at by for with from up down out off over i me my mine you your yours he him his she her hers it its we us our they them their ' +
  'is am are was were be been being do does did have has had will would can could should shall may might must not no yes yeah oh ooh uh ah hey ay ayy huh na la da ' +
  'this that these those there here what when where who why how which just like get got gon gonna wanna im ive id ill youre dont cant aint thats its').split(' '));

const THEMES: Record<string, string[]> = {
  money: ['money', 'cash', 'rich', 'paid', 'pay', 'bands', 'racks', 'dollar', 'dollars', 'bank', 'gold', 'diamond', 'diamonds', 'ice', 'stack', 'stacks', 'bills', 'check', 'cheque', 'wealth', 'millionaire', 'billion', 'million'],
  night: ['tonight', 'night', 'midnight', 'dark', 'moon', 'stars', 'late', 'evening', 'nightlife', 'sundown'],
  party: ['party', 'club', 'dance', 'dancing', 'floor', 'drink', 'drinks', 'shots', 'turn', 'lit', 'celebrate', 'weekend', 'friday', 'saturday', 'crowd', 'dj'],
  love: ['love', 'lover', 'heart', 'baby', 'kiss', 'darling', 'romance', 'forever', 'hold', 'touch', 'need', 'want'],
  fire: ['fire', 'burn', 'burning', 'flame', 'flames', 'hot', 'heat', 'lit', 'blaze'],
  sky: ['sky', 'fly', 'flying', 'high', 'higher', 'clouds', 'heaven', 'stars', 'up'],
  time: ['time', 'clock', 'forever', 'tomorrow', 'yesterday', 'today', 'now', 'minute', 'hour', 'seconds'],
  drive: ['drive', 'driving', 'car', 'road', 'ride', 'riding', 'highway', 'speed', 'fast', 'wheel', 'whip'],
  home: ['home', 'house', 'city', 'town', 'block', 'hood', 'street', 'streets'],
};
const THEME_OF = new Map<string, string>();
for (const [k, ws] of Object.entries(THEMES)) for (const w of ws) if (!THEME_OF.has(w)) THEME_OF.set(w, k);

const QUESTION = /^(who|what|where|when|why|how|do|does|did|can|could|would|will|are|is|ya|you|tell)$/;
const ANSWER = /^(yeah|yes|yeah,|i|im|i'm|we|right|nah|no|here|me|always|never|because|cause|cuz)$/;

export function norm(w: string): string {
  let x = w.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9']/g, '').replace(/'/g, '');
  if (x.endsWith('in') && x.length > 4 && !x.endsWith('ain')) x += 'g'; // runnin -> running
  return x;
}
const stem = (w: string) => norm(w).replace(/(ing|ed|es|s)$/, '');
const content = (w: string) => { const n = norm(w); return n.length >= 3 && !STOP.has(n); };

export interface Line { words: Word[]; start: number; end: number; }

/** Split words into sung lines: a pause of >= gap seconds (or a long word gap relative to tempo) ends a line. */
export function lines(words: Word[], gap = 0.45): Line[] {
  const out: Line[] = []; let cur: Word[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (cur.length && w.start - cur[cur.length - 1].end >= gap) { out.push({ words: cur, start: cur[0].start, end: cur[cur.length - 1].end }); cur = []; }
    cur.push(w);
    if (/[.!?]$/.test(w.w.trim())) { out.push({ words: cur, start: cur[0].start, end: w.end }); cur = []; }
  }
  if (cur.length) out.push({ words: cur, start: cur[0].start, end: cur[cur.length - 1].end });
  return out;
}

export const MODE_RULES: Record<Exclude<WordplayMode, 'off'>, { minP: number; kinds: LinkKind[]; minQuality: number }> = {
  natural: { minP: 0.7, kinds: ['phrase', 'exact', 'repeat'], minQuality: 0.72 },
  creative: { minP: 0.55, kinds: ['phrase', 'exact', 'repeat', 'theme', 'response'], minQuality: 0.5 },
  wild: { minP: 0.4, kinds: ['phrase', 'exact', 'repeat', 'theme', 'response'], minQuality: 0.4 },
};

const BASE: Record<LinkKind, number> = { phrase: 0.97, exact: 0.86, repeat: 0.8, theme: 0.66, response: 0.6 };
const minConf = (ws: Word[]) => ws.reduce((m, w) => Math.min(m, w.p), 1);

/**
 * Find lyrical hand-offs from A (leaving at or after `earliestA`) into B (entering in its first `inWindow` fraction).
 * Results are sorted by quality; only links that pass the mode's confidence and quality bars are returned.
 */
export function findLinks(A: Lyrics, B: Lyrics, mode: WordplayMode, opts: { earliestA: number; durA: number; durB: number; inWindow?: number }): WordLink[] {
  if (mode === 'off' || !A.words.length || !B.words.length) return [];
  const rule = MODE_RULES[mode];
  const la = lines(A.words).filter((l) => l.end >= opts.earliestA && l.end < opts.durA - 3);
  const lb = lines(B.words).filter((l) => l.start < opts.durB * (opts.inWindow ?? 0.6));
  const out: WordLink[] = [];
  const allA = A.words;
  for (const a of la) {
    const last = a.words[a.words.length - 1];
    // A must actually pause after the hand-off word, or we would clip the next word
    const nextA = allA.find((w) => w.start > last.start + 0.01);
    if (nextA && nextA.start - last.end < 0.2) continue;
    const tailA = a.words.slice(-3);
    const recentA = allA.filter((w) => w.end <= last.end + 0.01 && w.start >= last.end - 12);
    for (const b of lb) {
      // B's line must start cleanly (a pause before it), so it can enter on its own
      const prevB = [...B.words].reverse().find((w) => w.end <= b.start + 0.01 && w !== b.words[0]);
      if (prevB && b.start - prevB.end < 0.25) continue;
      const headB = b.words.slice(0, 3);
      const cands: { kind: LinkKind; oa: Word[]; ib: Word[]; landing: Word; text: string; bonus: number }[] = [];
      // phrase completion / continuation: last 2+ words of A == first 2+ words of B
      for (const n of [3, 2]) {
        if (a.words.length < n || b.words.length < n) continue;
        const ta = a.words.slice(-n).map((w) => norm(w.w)); const tb = b.words.slice(0, n).map((w) => norm(w.w));
        if (ta.join(' ') === tb.join(' ') && ta.some((w) => content(w))) { cands.push({ kind: 'phrase', oa: a.words.slice(-n), ib: b.words.slice(0, n), landing: b.words[0], text: `“${ta.join(' ')}” → “${tb.join(' ')}”`, bonus: 0.03 * n }); break; }
      }
      // exact: A's last content word == B's first content word (within B's first 3 words)
      if (content(last.w)) {
        const hit = headB.find((w) => stem(w.w) === stem(last.w));
        if (hit) cands.push({ kind: 'exact', oa: [last], ib: headB.slice(0, headB.indexOf(hit) + 1), landing: hit, text: `“…${norm(last.w)}” → “${headB.slice(0, headB.indexOf(hit) + 1).map((w) => norm(w.w)).join(' ')}…”`, bonus: hit === b.words[0] ? 0.05 : 0 });
      }
      // repeat: a content word said 2+ times in A's last 12 s, and present in B's opening line
      const counts = new Map<string, Word[]>();
      for (const w of recentA) if (content(w.w)) counts.set(stem(w.w), [...(counts.get(stem(w.w)) ?? []), w]);
      for (const [k, ws] of counts) {
        if (ws.length < 2) continue;
        const hit = b.words.slice(0, 5).find((w) => stem(w.w) === k);
        if (hit) cands.push({ kind: 'repeat', oa: ws.slice(-2), ib: b.words.slice(0, b.words.indexOf(hit) + 1), landing: hit, text: `“${norm(ws[0].w)}” repeated ${ws.length}× → B opens with “${norm(hit.w)}”`, bonus: Math.min(0.08, 0.02 * ws.length) });
      }
      // theme: same theme, different words, in A's last line and B's first line
      const ta = tailA.concat(a.words).map((w) => [w, THEME_OF.get(norm(w.w))] as const).filter(([, t]) => t);
      for (const [wa, th] of ta) {
        // same theme (or the same theme word sung inside both lines; boundary matches are 'exact')
        const wb = b.words.slice(0, 6).find((w) => THEME_OF.get(norm(w.w)) === th && !(stem(w.w) === stem(wa.w) && wa === last && w === b.words[0]));
        if (wb) { cands.push({ kind: 'theme', oa: [wa, last].filter((x, i, arr) => arr.indexOf(x) === i), ib: b.words.slice(0, b.words.indexOf(wb) + 1), landing: wb, text: `${th}: “${norm(wa.w)}” → “${norm(wb.w)}”`, bonus: 0 }); break; }
      }
      // call and response: A's line opens like a question/call, B's line opens like an answer
      if (QUESTION.test(norm(a.words[0].w)) && ANSWER.test(norm(b.words[0].w)) && a.words.length >= 3) {
        cands.push({ kind: 'response', oa: a.words, ib: b.words.slice(0, Math.min(4, b.words.length)), landing: b.words[0], text: `call “${a.words.map((w) => norm(w.w)).join(' ')}” → answer “${b.words.slice(0, 4).map((w) => norm(w.w)).join(' ')}”`, bonus: 0 });
      }
      for (const c of cands) {
        if (!rule.kinds.includes(c.kind)) continue;
        const conf = Math.min(minConf(c.oa), minConf(c.ib));
        if (conf < rule.minP) continue;
        // a link only lands if B's word comes soon after its line starts (the ear must connect them)
        const delay = c.landing.start - c.ib[0].start;
        if (delay > 1.6) continue;
        const rare = Math.min(1, (norm(c.landing.w).length - 2) / 6);
        const quality = Math.min(1, BASE[c.kind] * (0.75 + 0.25 * conf) * (0.85 + 0.15 * rare) + c.bonus - delay * 0.05);
        if (quality < rule.minQuality) continue;
        out.push({ kind: c.kind, out: c.oa, inn: c.ib, landing: c.landing, confidence: conf, quality, text: c.text });
      }
    }
  }
  // best per A hand-off word, then globally
  out.sort((x, y) => y.quality - x.quality);
  const seen = new Set<string>(); const res: WordLink[] = [];
  for (const l of out) { const k = `${l.out[l.out.length - 1].start.toFixed(2)}|${l.inn[0].start.toFixed(2)}`; if (seen.has(k)) continue; seen.add(k); res.push(l); }
  return res.slice(0, 12);
}
