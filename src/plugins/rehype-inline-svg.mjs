import fs from 'node:fs';
import path from 'node:path';

const ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (_, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16));
    }
    if (entity.startsWith('#')) {
      return String.fromCodePoint(parseInt(entity.slice(1), 10));
    }
    return ENTITY_MAP[entity] ?? `&${entity};`;
  });
}

function parseAttributes(raw) {
  const props = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = attrRe.exec(raw)) !== null) {
    const [, name, dbl, sgl] = m;
    const val = decodeEntities(dbl ?? sgl ?? '');
    if (name === 'class') {
      props.className = val.split(/\s+/).filter(Boolean);
    } else {
      props[name] = val;
    }
  }
  return props;
}

/**
 * Lightweight deterministic SVG XML -> HAST element parser.
 * Produces pure HAST element nodes compatible with both Markdown and MDX pipelines.
 */
function parseSvgToHast(svgSource) {
  const cleaned = svgSource
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();

  const root = { type: 'root', children: [] };
  const stack = [root];
  const tokenRe = /<(\/?)([a-zA-Z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;

  let m;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const [, closing, tagName, rawAttrs, selfClosing, text] = m;
    if (text !== undefined) {
      const parent = stack[stack.length - 1];
      // Preserve whitespace inside <text>, <tspan>, <style>, <title>, <desc>
      const keepWs =
        parent.type === 'element' &&
        ['text', 'tspan', 'style', 'title', 'desc'].includes(parent.tagName);
      if (keepWs || text.trim().length > 0) {
        parent.children.push({ type: 'text', value: decodeEntities(text) });
      }
      continue;
    }

    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const node = {
      type: 'element',
      tagName,
      properties: parseAttributes(rawAttrs || ''),
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root.children.find((n) => n.type === 'element' && n.tagName === 'svg') ?? null;
}

function scopeSvgSource(svgSource, slug) {
  const prefix = `eg-${slug}-`;
  const scopeClass = `.eg-fig-${slug}`;

  // Collect all internal IDs so we only rewrite local references
  const ids = new Set();
  for (const m of svgSource.matchAll(/\bid="([^"]+)"/g)) {
    ids.add(m[1]);
  }

  let out = svgSource;

  for (const id of ids) {
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\bid="${esc}"`, 'g'), `id="${prefix}${id}"`);
    out = out.replace(new RegExp(`url\\(#${esc}\\)`, 'g'), `url(#${prefix}${id})`);
    out = out.replace(new RegExp(`href="#${esc}"`, 'g'), `href="#${prefix}${id}"`);
  }

  // Namespace space-separated IDs inside aria-labelledby
  out = out.replace(/aria-labelledby="([^"]+)"/g, (_, val) => {
    const mapped = val
      .trim()
      .split(/\s+/)
      .map((id) => (ids.has(id) ? `${prefix}${id}` : id))
      .join(' ');
    return `aria-labelledby="${mapped}"`;
  });

  // Scope CSS inside <style> so theme follows site's html.dark class cleanly
  out = out.replace(/<style>([\s\S]*?)<\/style>/g, (_, css) => {
    let scoped = css;
    // Convert @media(prefers-color-scheme:dark){:root{...}} into html.dark .eg-fig-<slug>{...}
    scoped = scoped.replace(
      /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}/g,
      `html.dark ${scopeClass}{$1}`,
    );
    // Convert :root{...} into .eg-fig-<slug>{...}
    scoped = scoped.replace(/:root\s*\{([^}]*)\}/g, `${scopeClass}{$1}`);
    // Scope bare SVG element/class selectors so multiple figures never leak styles
    scoped = scoped.replace(/(^|\})\s*([^{}@]+)\{/g, (full, sep, selectorList) => {
      const trimmed = selectorList.trim();
      if (!trimmed || trimmed.startsWith('html.dark') || trimmed.startsWith(scopeClass)) {
        return full;
      }
      const rewritten = trimmed
        .split(',')
        .map((sel) => {
          const s = sel.trim();
          if (!s || s.startsWith(scopeClass) || s.startsWith('html.dark')) return s;
          return `${scopeClass} ${s}`;
        })
        .join(',');
      return `${sep}${rewritten}{`;
    });
    return `<style>${scoped}</style>`;
  });

  return out;
}

function createFigureNode(svgHast, slug, caption) {
  // Ensure responsive width/height scaling via viewBox
  if (svgHast.properties) {
    delete svgHast.properties.width;
    delete svgHast.properties.height;
    svgHast.properties.className = [...(svgHast.properties.className ?? []), 'doc-figure-svg'];
  }

  const children = [
    {
      type: 'element',
      tagName: 'div',
      properties: { className: ['doc-figure-canvas', `eg-fig-${slug}`] },
      children: [svgHast],
    },
  ];

  if (caption) {
    children.push({
      type: 'element',
      tagName: 'figcaption',
      properties: { className: ['doc-figure-caption'] },
      children: [{ type: 'text', value: caption }],
    });
  }

  return {
    type: 'element',
    tagName: 'figure',
    properties: { className: ['doc-figure'] },
    children,
  };
}

function getStandaloneFigureImg(node) {
  if (node.type !== 'element' || node.tagName !== 'p' || !Array.isArray(node.children)) {
    return null;
  }
  const meaningful = node.children.filter(
    (c) => !(c.type === 'text' && c.value.trim() === ''),
  );
  if (meaningful.length !== 1) return null;
  const child = meaningful[0];
  if (child.type !== 'element' || child.tagName !== 'img') return null;
  const src = child.properties?.src;
  if (typeof src !== 'string' || !src.startsWith('/figures/') || !src.endsWith('.svg')) {
    return null;
  }
  return { src, alt: typeof child.properties?.alt === 'string' ? child.properties.alt : '' };
}

export default function rehypeInlineSvg() {
  const publicDir = path.resolve(process.cwd(), 'public');

  return (tree) => {
    const visitChildren = (parent) => {
      if (!Array.isArray(parent.children)) return;
      for (let i = 0; i < parent.children.length; i++) {
        const node = parent.children[i];
        const imgInfo = getStandaloneFigureImg(node);
        if (imgInfo) {
          const relPath = imgInfo.src.replace(/^\/+/, '');
          const absPath = path.join(publicDir, relPath);
          if (fs.existsSync(absPath)) {
            const slug = relPath
              .replace(/^figures\//, '')
              .replace(/\.svg$/, '')
              .replace(/[^a-zA-Z0-9_-]+/g, '-');
            const rawSvg = fs.readFileSync(absPath, 'utf8');
            const scopedSvg = scopeSvgSource(rawSvg, slug);
            const svgHast = parseSvgToHast(scopedSvg);
            if (svgHast) {
              parent.children[i] = createFigureNode(svgHast, slug, imgInfo.alt);
              continue;
            }
          }
        }
        visitChildren(node);
      }
    };

    visitChildren(tree);
  };
}
