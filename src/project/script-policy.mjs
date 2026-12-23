// Conservative static inspection, never shell execution or a malicious-code sandbox.
export const npmWorkspaceArgs = args => args.some(arg => /^(?:--workspaces?|-w|-ws)(?:=|$)/.test(arg));
export const DANGEROUS_SCRIPT =
  /(?:\b(?:deploy|publish|release|push|install|uninstall|curl|wget|Invoke-WebRequest|Remove-Item|rm|rmdir|del|dropdb|psql|prisma\s+(?:migrate|db)|docker|terraform|sudo)\b|(?:^|\s)(?:>|>>|\|))/i;
export function scriptTokens(text) {
  if (typeof text !== 'string' || text.length > 65536) throw Error('Validation script exceeds discovery bounds');
  const result = [];
  let token = '',
    quote = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\\' && text[i + 1] === quote) token += text[++i];
      else token += char;
    } else if (char === '"' || char === "'") quote = char;
    else if (/\s|[;&|<>]/.test(char)) {
      if (token) {
        result.push(token);
        token = '';
      }
    } else token += char;
  }
  if (quote) throw Error('Ambiguous validation script quoting; human review required');
  if (token) result.push(token);
  if (result.length > 4096) throw Error('Validation token discovery bound exceeded');
  return result;
}
export function npmScriptReferences(text) {
  const words = scriptTokens(text),
    names = [];
  const blocked = reason => ({ names, blockedReason: reason });
  for (let i = 0; i < words.length; i++) {
    const manager = words[i].replaceAll('\\', '/').split('/').at(-1).toLowerCase();
    if (!/^(?:npm|pnpm|yarn)(?:\.cmd|\.exe)?$/.test(manager)) continue;
    if (!/^npm(?:\.cmd|\.exe)?$/.test(manager))
      return blocked(
        'The script runs another through a package manager other than npm, which Chalko does not follow. Set the command it ends in under checks in chalko.config.json.',
      );
    // npm accepts context options after the script name too. Conservatively
    // refuse them anywhere rather than pretending to interpret shell forwarding.
    if (
      words.some(w =>
        /^(?:--prefix|--cwd|--workspace|--workspaces|--global|--userconfig|--globalconfig|--script-shell|--location)(?:=|$)|^-[wCg]/.test(
          w,
        ),
      )
    )
      return blocked('Validation changes package or shell context; explicit review is required.');
    if (
      words.some(
        w => w === '--no-ignore-scripts' || (w.startsWith('--ignore-scripts=') && w !== '--ignore-scripts=true'),
      )
    )
      return blocked('Validation overrides lifecycle-script policy; explicit review is required.');
    if (words.some(w => /^(?:cd|chdir|pushd|popd)$/i.test(w)))
      return blocked('Validation changes directory before package delegation; explicit review is required.');
    let j = i + 1;
    while (words[j]?.startsWith('-')) {
      if (/^(?:--silent|-s|--ignore-scripts|--if-present|--foreground-scripts|--loglevel=[a-z]+)$/.test(words[j])) {
        j++;
        continue;
      }
      return blocked('Validation changes package context or uses unreviewed npm options.');
    }
    const command = words[j],
      name = ['run', 'run-script', 'rum', 'urn'].includes(command)
        ? words[j + 1]
        : ['test', 't', 'tst'].includes(command)
          ? 'test'
          : null;
    if (!name || name.startsWith('-') || /[\x00-\x1f$\x60*?]|%[^%]+%/.test(name))
      return blocked('Validation npm delegation cannot be resolved statically.');
    names.push(name);
  }
  return { names, blockedReason: null };
}
export function inspectValidationChain(scripts, entry) {
  const visited = [],
    done = new Set(),
    active = new Set();
  let bytes = 0;
  function visit(name) {
    if (active.has(name)) return 'Validation script dependency cycle requires human review.';
    if (done.has(name)) return null;
    if (visited.length >= 200) return 'Validation script dependency bound exceeded.';
    if (!scripts || !Object.hasOwn(scripts, name) || typeof scripts[name] !== 'string')
      return 'Validation references an unavailable package script.';
    const text = scripts[name];
    bytes += Buffer.byteLength(text);
    if (bytes > 1048576) return 'Validation script text bound exceeded.';
    visited.push(name);
    active.add(name);
    if (DANGEROUS_SCRIPT.test(text)) return 'Validation script chain contains operations requiring human review.';
    if (/npm_config_ignore_scripts\s*=|npm_config_ignore-scripts\s*=/i.test(text))
      return 'Validation overrides lifecycle-script policy; explicit review is required.';
    let refs;
    try {
      refs = npmScriptReferences(text);
    } catch {
      return 'Validation script syntax requires human review.';
    }
    if (refs.blockedReason) return refs.blockedReason;
    for (const dependency of refs.names) {
      const reason = visit(dependency);
      if (reason) return reason;
    }
    active.delete(name);
    done.add(name);
    return null;
  }
  return { blockedReason: visit(entry), scripts: visited };
}
