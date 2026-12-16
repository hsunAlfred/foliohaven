import type { Plugin } from 'vite';
export function astroAssetCache(): {
  readonly vitePlugin: Plugin;
  readonly finalize: (outputRoot: string) => Promise<void>;
  readonly integration: {
    readonly name: string;
    readonly hooks: {
      readonly 'astro:build:done': (options: {
        readonly dir: URL;
      }) => Promise<void>;
    };
  };
};
