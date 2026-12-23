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
const GROUP_OPENS = /^[({!]+/;
const GROUP_CLOSES = /[)}]+$/;
const NPM_RUN = ['run', 'run-script', 'rum', 'urn'];
// Options that leave the choice of tests as it is, whatever runner gets them.
const PASSED_HARMLESS =
  /^--(?:coverage|ci|run|silent|quiet|verbose|if-present|passWithNoTests|no-[\w-]+|watch=false|watchAll=false|reporters?=.+|color)$|^-s$/;
/** Whether an npm, pnpm or yarn command passes a package script words that may choose what it runs, as npm test -- cart does. */
export function passesArguments(words) {
  const at = words.findIndex((word, i) => i > 0 && !word.startsWith('-'));
  const last = NPM_RUN.includes(words[at]) ? at + 1 : at;
  return at > 0 && words.slice(last + 1).some(word => word !== '--' && !PASSED_HARMLESS.test(word));
}
const COMPUTED_NAME = /[\x00-\x1f$\x60*?]|%[^%]+%/;
// Names pnpm and yarn have no command of their own for, so that without run they are the package's script.
const OWN_NAME = /:|^(?:lint|build|typecheck|type-check|types|unit|coverage|e2e|compile|format)$/;
/** The package script a pnpm or yarn command runs in its own folder, or null. An option before the name, such as --filter or
 * -r, can choose other packages, and any other command does something else. */
export function delegatedScript(words) {
  let at = 1;
  while (/^(?:--silent|-s)$/.test(words[at] ?? '')) at++;
  const command = (words[at] ?? '').replace(GROUP_CLOSES, '');
  const name =
    command === 'run'
      ? words[at + 1]?.replace(GROUP_CLOSES, '')
      : command === 'test' || OWN_NAME.test(command)
        ? command
        : null;
  return name && !name.startsWith('-') && !COMPUTED_NAME.test(name) ? name : null;
}
/** The package scripts a script runs through npm, pnpm or yarn. scripts are the package's own. */
export function npmScriptReferences(text, scripts = {}) {
  // A command in a subshell or a group is one too: (cd sub && yarn run a) && node --test.
  const words = scriptTokens(text)
      .map(word => word.replace(GROUP_OPENS, ''))
      .filter(Boolean),
    names = [];
  const blocked = reason => ({ names, blockedReason: reason });
  for (let i = 0; i < words.length; i++) {
    const manager = words[i].replaceAll('\\', '/').split('/').at(-1).toLowerCase();
    if (!/^(?:npm|pnpm|yarn)(?:\.cmd|\.exe)?$/.test(manager)) continue;
    const npm = /^npm(?:\.cmd|\.exe)?$/.test(manager);
    // npm accepts context options after the script name too, and pnpm and yarn pass them on. Conservatively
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
    if (!npm) {
      const name = delegatedScript(words.slice(i));
      if (!name)
        return blocked(
          'The script uses pnpm or yarn in a way Chalko does not follow. Set the command it ends in under checks in chalko.config.json.',
        );
      // npm is told to skip these; whether pnpm and yarn run them depends on their version and settings.
      if (Object.hasOwn(scripts, 'pre' + name) || Object.hasOwn(scripts, 'post' + name))
        return blocked(
          'Validation runs a script that has a pre or post script through pnpm or yarn; explicit review is required.',
        );
      names.push(name);
      continue;
    }
    let j = i + 1;
    while (words[j]?.startsWith('-')) {
      if (/^(?:--silent|-s|--ignore-scripts|--if-present|--foreground-scripts|--loglevel=[a-z]+)$/.test(words[j])) {
        j++;
        continue;
      }
      return blocked('Validation changes package context or uses unreviewed npm options.');
    }
    const command = words[j]?.replace(GROUP_CLOSES, ''),
      name = NPM_RUN.includes(command)
        ? words[j + 1]?.replace(GROUP_CLOSES, '')
        : ['test', 't', 'tst'].includes(command)
          ? 'test'
          : null;
    if (!name || name.startsWith('-') || COMPUTED_NAME.test(name))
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
      refs = npmScriptReferences(text, scripts);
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
