// The software search behind "where can I use MATLAB?" (DECISIONS.md D42). Inventories are small
// per org (a few thousand distinct names), so the org's names are scored here rather than with a
// Postgres extension (pg_trgm/unaccent aren't guaranteed on managed databases):
//
//   - case, accents, ®/™, punctuation and version numbers don't matter ("Autodesk AutoCAD 2025"
//     ~ "autocad")
//   - every query word must hit a word of the name: exact > prefix > inside > initials ("vsc" ->
//     Visual Studio Code) > typo (trigram similarity, "matlb" -> MATLAB)
//   - a few everyday names map to the product people mean (vscode, excel, word, office, ...)
const ALIASES: Record<string, string> = {
  vscode: "visual studio code",
  excel: "excel office 365",
  word: "word office 365",
  powerpoint: "powerpoint office 365",
  ppt: "powerpoint office 365",
  office: "office 365",
  acad: "autocad",
  solid: "solidworks",
  py: "python",
  nodejs: "node",
  chrome: "google chrome",
};

export function normalize(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[®™©]/g, "")
    .replace(/\(.*?\)/g, " ") // "(x64)", "(64-bit)"
    .replace(/\b(x64|x86|64-bit|32-bit|amd64|win64)\b/g, " ")
    .replace(/[^a-z0-9+#.]+/g, " ")
    .replace(/(^|\s)v?\d+(\.\d+)+(?=\s|$)/g, " ") // version numbers: 2.4.1, v10.2
    .replace(/\s+/g, " ")
    .trim();
}

const words = (s: string) => normalize(s).split(" ").filter(Boolean);

function trigrams(w: string): Set<string> {
  const p = `  ${w} `;
  const out = new Set<string>();
  for (let i = 0; i < p.length - 2; i++) out.add(p.slice(i, i + 3));
  return out;
}
export function similarity(a: string, b: string): number {
  const A = trigrams(a),
    B = trigrams(b);
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n / (A.size + B.size - n);
}

// 0 = no match; otherwise higher is better (max 1).
export function score(query: string, name: string): number {
  const q = words(query);
  if (!q.length) return 0;
  const n = words(name);
  if (!n.length) return 0;
  const initials = n.map((w) => w[0]).join("");
  let total = 0;
  for (const w of q) {
    let best = 0;
    for (const x of n) {
      if (x === w) best = Math.max(best, 1);
      else if (x.startsWith(w)) best = Math.max(best, 0.9 - Math.min(0.3, (x.length - w.length) * 0.02));
      else if (w.length >= 3 && x.includes(w)) best = Math.max(best, 0.7);
      else if (w.length >= 4) {
        const s = similarity(w, x);
        if (s >= 0.4) best = Math.max(best, s * 0.75);
      }
    }
    if (best === 0 && w.length >= 2 && initials.includes(w)) best = 0.8;
    if (best === 0) {
      const alias = ALIASES[w];
      if (alias) best = Math.max(0, ...alias.split(" ").map((a) => (n.includes(a) ? 0.85 : 0)));
    }
    if (best === 0) return 0;
    total += best;
  }
  // Names with fewer extra words rank above long bundles ("MATLAB" before "MATLAB Runtime Compiler").
  return (total / q.length) * (1 - Math.min(0.2, (n.length - q.length) * 0.03));
}

// The best-matching names, best first.
export function rank<T extends { name: string }>(query: string, items: T[], limit = 20): (T & { score: number })[] {
  return items
    .map((it) => ({ ...it, score: score(query, it.name) }))
    .filter((it) => it.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}
