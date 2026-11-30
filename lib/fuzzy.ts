// Fuzzy name normalization. Repository search is not here — the host owns that.

export function normalize(name: unknown) {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[.\-_\s]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
