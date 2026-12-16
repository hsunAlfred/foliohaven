import {
  IMMUTABLE_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
} from '../asset-cache.mjs';

export const validCacheControl = (value) =>
  value === undefined ||
  value === IMMUTABLE_CACHE_CONTROL ||
  value === REVALIDATE_CACHE_CONTROL;

export const selectedCacheControl = (file) =>
  file.cacheControl ?? REVALIDATE_CACHE_CONTROL;

function directives(value) {
  if (typeof value !== 'string' || !value || /[\r\n]/u.test(value)) return null;
  const result = new Map();
  for (const raw of value.split(',')) {
    const match = /^\s*([a-z][a-z0-9-]*)(?:\s*=\s*([^,]+?))?\s*$/iu.exec(raw);
    if (!match) return null;
    const name = match[1].toLowerCase();
    if (result.has(name)) return null;
    let value = match[2]?.trim().toLowerCase() ?? null;
    if (value !== null && /^"[0-9]+"$/u.test(value)) value = value.slice(1, -1);
    if (name === 'max-age' && value !== null && /^\d+$/u.test(value))
      value = String(Number(value));
    result.set(name, value);
  }
  return result;
}

export function hasImmutableCacheControl(value) {
  return (
    typeof value === 'string' && /(?:^|,)\s*immutable\s*(?:,|$)/iu.test(value)
  );
}

export function publicCacheControlMatches(value, expected) {
  const parsed = directives(value);
  const wanted = directives(expected);
  if (!parsed || !wanted || parsed.size !== wanted.size) return false;
  return [...wanted].every(
    ([name, directive]) => parsed.has(name) && parsed.get(name) === directive,
  );
}
