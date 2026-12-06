import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Which screens a change can affect. The rendered UI check used to open only the configured routes (by default "/"), so an
// edit to another screen was never rendered or seen by the visual review. Routes come from file-based routers: Expo Router
// and Next.js app/ (page files) or pages/. Dynamic segments ([id]) need a value and are skipped.
const SESSION = '.chalko/session.json',
  SOURCE = /\.(?:[cm]?[jt]sx?|mdx)$/,
  MAX_EXTRA_ROUTES = 3,
  REACH_DEPTH = 3;

/** Route for a router file, or null when it is not a page (layouts, API routes, special files, dynamic segments). */
export function routeFromFile(path, router) {
  const rest = path.slice(router.dir.length + 1),
    parts = rest.split('/');
  let name = parts.pop();
  if (!SOURCE.test(name)) return null;
  name = name.replace(SOURCE, '').replace(/\.(?:web|ios|android|native)$/, '');
  if (router.kind === 'next-app') {
    if (name !== 'page') return null;
  } else {
    if (/^[_+]/.test(name) || (router.kind === 'next-pages' && parts[0] === 'api')) return null;
    if (name !== 'index') parts.push(name);
  }
  const segments = parts.filter(s => !/^\(.*\)$/.test(s));
  if (segments.some(s => /[\[\]]/.test(s) || s.startsWith('@'))) return null;
  return '/' + segments.join('/');
}
/** The project's file-based router, from package.json dependencies and inventory paths; null when there is none. */
export async function detectRouter(root, files) {
  let deps = {};
  try {
    const p = JSON.parse((await readFile(join(root, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
    deps = { ...p.dependencies, ...p.devDependencies };
  } catch {}
  const has = dir => files.some(f => f.startsWith(dir + '/'));
  if (deps['expo-router']) for (const dir of ['src/app', 'app']) if (has(dir)) return { kind: 'expo-router', dir };
  if (deps.next) {
    for (const dir of ['src/app', 'app'])
      if (files.some(f => f.startsWith(dir + '/') && /\/page\.[cm]?[jt]sx?$/.test(f))) return { kind: 'next-app', dir };
    for (const dir of ['src/pages', 'pages']) if (has(dir)) return { kind: 'next-pages', dir };
  }
  return null;
}
/** Routes whose page file changed or imports a changed file within three hops, nearest first. */
export function affectedRoutes(files, imports, changed, router) {
  const out = [];
  for (const file of files.filter(f => f.startsWith(router.dir + '/'))) {
    const route = routeFromFile(file, router);
    if (!route) continue;
    let depth = changed.has(file) ? 0 : null,
      frontier = [file];
    const seen = new Set(frontier);
    for (let d = 1; depth === null && d <= REACH_DEPTH && frontier.length; d++) {
      const next = [];
      for (const f of frontier)
        for (const g of imports[f] ?? [])
          if (!seen.has(g)) {
            seen.add(g);
            next.push(g);
            if (changed.has(g)) depth ??= d;
          }
      frontier = next;
    }
    if (depth !== null) out.push({ route, depth });
  }
  return [
    ...new Map(
      out.sort((a, b) => a.depth - b.depth || a.route.localeCompare(b.route, 'en')).map(r => [r.route, r]),
    ).values(),
  ].map(r => r.route);
}
/** Session paths the current agent session changed, from the baseline the gate writes before each run; null without one. */
export async function sessionChangedPaths(root, hashes) {
  let session;
  try {
    session = JSON.parse(await readFile(join(root, SESSION), 'utf8'));
  } catch {
    return null;
  }
  if (typeof session?.baseHead !== 'string') return null;
  const { sessionChanges } = await import('./session-changes.mjs');
  return sessionChanges(root, session.baseHead, undefined, { carried: session.carried ?? null, hashes });
}
/** Routes to render and the views the visual review receives. Affected screens come first for the visual review, which takes
 * at most maxViews views; the metric check renders the configured routes plus up to three affected ones at every viewport. */
export async function uiPlan(root, { routes, viewports, manifest, maxViews, viewId }) {
  let reached = [];
  const router = manifest ? await detectRouter(root, manifest.files) : null;
  if (router) {
    const changed = await sessionChangedPaths(root, manifest.fileHashes);
    if (changed) reached = affectedRoutes(manifest.files, manifest.fileImports ?? {}, changed, router);
  }
  // Configured routes are always rendered; affected ones join them. The visual review takes affected screens nearest the change
  // first, configured or not, then the remaining configured routes.
  const extra = reached.filter(r => !routes.includes(r)).slice(0, MAX_EXTRA_ROUTES),
    all = [...routes, ...extra];
  const ordered = [...reached.filter(r => all.includes(r)), ...routes.filter(r => !reached.includes(r))];
  return {
    routes: all,
    affected: extra,
    visualViews: ordered.flatMap(r => viewports.map(v => viewId(r, v))).slice(0, maxViews),
  };
}
