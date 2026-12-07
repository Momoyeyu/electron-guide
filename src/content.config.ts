import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const docs = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/docs' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    module: z.enum(['start', 'typescript', 'electron', 'runtime', 'engineering', 'cheatsheet']),
    order: z.number(),
    badge: z.string().optional(),
    tags: z.array(z.string()).default([]),
    updated: z.string().default('2026-12-04'),
  }),
});

export const collections = { docs };
