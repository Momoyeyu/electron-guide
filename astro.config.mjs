// @ts-check
import { defineConfig, passthroughImageService } from 'astro/config';
import mdx from '@astrojs/mdx';
import tailwindcss from '@tailwindcss/vite';
import rehypeInlineSvg from './src/plugins/rehype-inline-svg.mjs';

const pagesUrl = process.env.CI_PAGES_URL;
const parsedPages = pagesUrl ? new URL(pagesUrl) : null;
const site = process.env.SITE_URL || parsedPages?.origin || 'http://127.0.0.1:4321';
const base = process.env.BASE_PATH || (parsedPages ? parsedPages.pathname : '/');

export default defineConfig({
  site,
  base,
  integrations: [mdx()],
  image: {
    service: passthroughImageService(),
  },
  markdown: {
    rehypePlugins: [rehypeInlineSvg],
    shikiConfig: {
      themes: {
        light: 'github-light',
        dark: 'github-dark-dimmed',
      },
      defaultColor: false,
    },
  },
  vite: {
    plugins: [tailwindcss()],
  },
});
