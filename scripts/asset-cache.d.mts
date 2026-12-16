export const ASSET_CACHE_MANIFEST_PATH: 'assets/foliohaven-cache.json';
export const IMMUTABLE_CACHE_CONTROL: 'public, max-age=31536000, immutable';
export const REVALIDATE_CACHE_CONTROL: 'public, max-age=0, must-revalidate';
export const MAX_ASSET_CACHE_BYTES: number;
export const MAX_ASSET_CACHE_FILES: number;
export interface CacheAssetFile {
  readonly path: string;
  readonly byteSize: number;
  readonly sha256: string;
}
export interface AssetCacheManifest {
  readonly schemaVersion: 1;
  readonly files: readonly CacheAssetFile[];
}
export type AssetCacheFiles = ReadonlyMap<
  string,
  { readonly byteSize: number; readonly sha256: string }
>;
export class AssetCacheError extends Error {
  readonly code: 'ASSET_CACHE_MANIFEST_INVALID';
}
export function isCacheAssetPath(value: unknown): value is string;
export function parseAssetCacheManifest(
  value: unknown,
  files: AssetCacheFiles,
): ReadonlySet<string>;
export function readAssetCacheManifest(
  outputRoot: string,
  files: AssetCacheFiles,
  options?: { readonly signal?: AbortSignal },
): Promise<ReadonlySet<string>>;
