import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { getModule } from '../data/navigation';
import { withBase } from '../utils/url';

export const GET: APIRoute = async () => {
  const docs = await getCollection('docs');
  const items = docs.map((doc) => ({
    title: doc.data.title,
    description: doc.data.description,
    moduleTitle: getModule(doc.data.module).shortTitle,
    url: withBase(`/docs/${doc.id}/`),
    text: (doc.body || '')
      .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?|```/g, ' '))
      .replace(/[#*`>\[\]|_-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 6000),
  }));
  return new Response(JSON.stringify(items), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
};
