// Small, fast, non-cryptographic string hashes for cache keys and stable ids (pure).

/** FNV-1a 32-bit over UTF-16 code units. */
export function fnv1a(s: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Short cache key: two independent 32-bit hashes + length, base36. Collisions are practically impossible for chat text. */
export function hashKey(s: string): string {
  return `${fnv1a(s).toString(36)}${fnv1a(s, 0x01234567).toString(36)}${s.length.toString(36)}`;
}
