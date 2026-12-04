const rawBase = import.meta.env.BASE_URL || '/';
const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;

export function withBase(path: string): string {
  const clean = path.replace(/^\/+/, '');
  return clean ? `${normalizedBase}${clean}` : normalizedBase;
}

export function stripBase(pathname: string): string {
  const baseNoSlash = normalizedBase.replace(/\/$/, '');
  if (baseNoSlash && pathname.startsWith(baseNoSlash)) {
    const rest = pathname.slice(baseNoSlash.length);
    return rest || '/';
  }
  return pathname;
}
