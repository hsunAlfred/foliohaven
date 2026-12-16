export function validCacheControl(value: unknown): boolean;
export function selectedCacheControl(file: {
  readonly cacheControl?: string;
}): string;
export function hasImmutableCacheControl(value: unknown): boolean;
export function publicCacheControlMatches(
  value: unknown,
  expected: string,
): boolean;
