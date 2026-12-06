import { posix } from 'node:path';

const HTML_ENTRY = /\.(?:html?|shtml)$/i;
const STYLE_SOURCE = /\.(?:css|scss|sass|less|styl)$/i;
const ASSET_TAG = /<(script|link|iframe)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const STYLE_IMPORT = /@import\s+(?:url\(\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s);]+))/gi;

export const isStyleSource = path => STYLE_SOURCE.test(path);
export function hasComputedModuleImports(source) {
  const call = /\b(?:import|require)(?<gap>(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)*)\(\s*/g;
  const literal = /^(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')\s*[,)]/;
  for (const match of source.matchAll(call)) {
    const argument = match.index + match[0].length;
    // A comment may hide even a literal target from the static edge scanner.
    if (
      source[argument] &&
      source[argument] !== ')' &&
      (match.groups.gap.includes('/') || !literal.test(source.slice(argument, argument + 1024)))
    )
      return true;
  }
  return false;
}

function attribute(tag, name) {
  const match = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function localAsset(ref, file, byPath) {
  if (!ref) return null;
  let target = ref.trim().split(/[?#]/, 1)[0];
  if (!target || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)) return null;
  try {
    target = decodeURIComponent(target);
  } catch {
    return null;
  }
  if (target.includes('\\') || target.includes('\0')) return null;
  const path = posix.normalize(posix.join(posix.dirname(file), target));
  if (!target.startsWith('/')) return byPath.has(path) ? path : null;
  const originPath = target.replace(/^\/+/, '');
  // Common source and static-root layouts. An ambiguous URL binds all repository candidates.
  return [path, originPath, 'public/' + originPath, 'static/' + originPath].filter(candidate => byPath.has(candidate));
}

export function linkWebAssets(graph, files, read) {
  const paths = new Set(files);
  const additions = new Map();
  function link(left, right) {
    if (!right || left === right) return;
    for (const [from, to] of [
      [left, right],
      [right, left],
    ]) {
      if (!additions.has(from)) additions.set(from, new Set(graph[from] ?? []));
      additions.get(from).add(to);
    }
  }
  function linkAsset(file, ref) {
    const targets = localAsset(ref, file, paths);
    for (const target of Array.isArray(targets) ? targets : [targets]) link(file, target);
  }

  for (const file of files) {
    if (HTML_ENTRY.test(file)) {
      for (const [tag, element] of read(file)
        .replace(/<!--[\s\S]*?-->/g, '')
        .matchAll(ASSET_TAG)) {
        if (element.toLowerCase() === 'link') {
          if (/\b(?:stylesheet|modulepreload)\b/i.test(attribute(tag, 'rel') ?? ''))
            linkAsset(file, attribute(tag, 'href'));
        } else linkAsset(file, attribute(tag, 'src'));
      }
    }
    if (isStyleSource(file)) {
      for (const [, double, single, unquoted] of read(file).matchAll(STYLE_IMPORT))
        linkAsset(file, double ?? single ?? unquoted);
    }
    // A module and its imported stylesheet share selector contracts in both directions.
    for (const dependency of graph[file] ?? []) if (isStyleSource(dependency)) link(file, dependency);
  }
  for (const [path, dependencies] of additions) graph[path] = [...dependencies].sort();
  return graph;
}
