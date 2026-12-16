import { describe, expect, it } from 'vitest';
import {
  IMMUTABLE_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
} from '../../scripts/asset-cache.mjs';
import {
  hasImmutableCacheControl,
  publicCacheControlMatches,
  selectedCacheControl,
  validCacheControl,
} from '../../scripts/cloudflare/cache-policy.mjs';

describe('Cloudflare cache policy', () => {
  it('uses frozen policy and keeps absent legacy policy unchanged', () => {
    expect(selectedCacheControl({})).toBe(REVALIDATE_CACHE_CONTROL);
    expect(
      selectedCacheControl({ cacheControl: IMMUTABLE_CACHE_CONTROL }),
    ).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(validCacheControl(undefined)).toBe(true);
    expect(validCacheControl(REVALIDATE_CACHE_CONTROL)).toBe(true);
    expect(validCacheControl(IMMUTABLE_CACHE_CONTROL)).toBe(true);
    for (const value of [null, '', 'public, max-age=60', 5, {}])
      expect(validCacheControl(value)).toBe(false);
  });
  it.each([
    'public, max-age=31536000, immutable',
    ' IMMUTABLE , MAX-AGE = 31536000 , PUBLIC ',
    'public, immutable, max-age="31536000"',
    'public, max-age=031536000, immutable',
  ])('matches equivalent immutable response directives: %s', (value) => {
    expect(publicCacheControlMatches(value, IMMUTABLE_CACHE_CONTROL)).toBe(
      true,
    );
  });
  it.each([
    undefined,
    '',
    'public, max-age=0, must-revalidate',
    'public, max-age=31536000',
    'public, max-age=31536000, max-age=31536000, immutable',
    'public, max-age=31536000, max-age=0, immutable',
    'public, max-age=31536000, immutable, no-store',
    'public, max-age=31536000, immutable, s-maxage=60',
    'public, max-age=31536000, immutable=true',
    'public,,max-age=31536000,immutable',
    'public, max-age=31536000, immutable\r\n',
  ])('rejects missing, conflicting or extra response policy: %s', (value) => {
    expect(publicCacheControlMatches(value, IMMUTABLE_CACHE_CONTROL)).toBe(
      false,
    );
  });
  it('accepts semantic revalidation policy and rejects long-lived stale media', () => {
    expect(
      publicCacheControlMatches(
        ' MUST-REVALIDATE, max-age=0 , Public ',
        REVALIDATE_CACHE_CONTROL,
      ),
    ).toBe(true);
    expect(
      publicCacheControlMatches(
        IMMUTABLE_CACHE_CONTROL,
        REVALIDATE_CACHE_CONTROL,
      ),
    ).toBe(false);
  });
  it.each([
    'public, max-age=31536000, immutable',
    'MAX-AGE = "60", IMMUTABLE, public',
    'public, max-age=0, max-age=60, immutable',
    'public, max-age=0, immutable',
    'public, immutable',
  ])('conservatively protects a remotely immutable URL: %s', (value) => {
    expect(hasImmutableCacheControl(value)).toBe(true);
  });
  it.each([
    undefined,
    '',
    'public, max-age=31536000',
    'public, immutable=true, max-age=31536000',
  ])('does not classify an ordinary response as immutable: %s', (value) => {
    expect(hasImmutableCacheControl(value)).toBe(false);
  });
});
