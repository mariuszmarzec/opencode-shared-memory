const PATH_PATTERN = /(?:^|[\s("'`])((?:[\w@.-]+\/)*[\w.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|kt|kts|java|py|go|rs|sql|json|yaml|yml|md|gradle|sh))/g;
const SYMBOL_PATTERN = /\b(?:[A-Z][A-Za-z0-9]{2,}|[a-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+)\b/g;
function normalize(value) { return String(value || "").toLowerCase().replace(/\\/g, "/").replace(/[^\p{L}\p{N}._/-]+/gu, ""); }
export function extractTaskSignals(value) {
  const text = String(value || "").slice(0, 12000);
  const paths = [...text.matchAll(PATH_PATTERN)].map((match) => normalize(match[1])).filter(Boolean);
  const symbols = [...text.matchAll(SYMBOL_PATTERN)].map((match) => normalize(match[0])).filter((item) => item.length >= 3);
  return { paths: [...new Set(paths)].slice(0, 24), symbols: [...new Set(symbols)].slice(0, 40) };
}
export function scoreTaskSignals(querySignals, recordSignals = {}) {
  const queryPaths = new Set(querySignals?.paths || []), querySymbols = new Set(querySignals?.symbols || []);
  const recordPaths = new Set(recordSignals?.paths || []), recordSymbols = new Set(recordSignals?.symbols || []);
  const matchedPaths = [...queryPaths].filter((item) => recordPaths.has(item));
  const matchedSymbols = [...querySymbols].filter((item) => recordSymbols.has(item));
  const pathScore = matchedPaths.length ? Math.min(1, matchedPaths.length / Math.max(1, queryPaths.size)) : 0;
  const symbolScore = matchedSymbols.length ? Math.min(1, matchedSymbols.length / Math.max(1, querySymbols.size)) : 0;
  return { score: Math.min(1, pathScore * 0.7 + symbolScore * 0.3), matchedPaths, matchedSymbols };
}
export function memoryConfidence(record) {
  const explicit = Number(record?.metadata?.confidence);
  if (record?.type === "decision" && record?.status === "accepted") return Math.max(Number.isFinite(explicit) && explicit >= 0 && explicit <= 1 ? explicit : 0, 0.8);
  if (Number.isFinite(explicit) && explicit >= 0 && explicit <= 1) return explicit;
  const refs = record?.metadata?.provenance?.sourceRefs;
  if (Array.isArray(refs) && refs.length) return Math.min(0.9, 0.58 + refs.length * 0.06);
  return record?.type === "decision" && record?.status === "accepted" ? 0.8 : 0.42;
}
export function confidenceLabel(value) { return value >= 0.75 ? "high" : value >= 0.5 ? "medium" : "low"; }
