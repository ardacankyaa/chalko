// What the tests that existed before a session check, so an edit that removes or loosens it is seen. Test files are not
// validators (an agent must add and update tests to meet the regression rule), but turning an existing `20` into `4` makes a
// wrong product pass. The rule is textual and works across languages: an assertion is a statement that starts with a common
// assertion call, read up to its closing bracket, compared with whitespace and trailing commas outside literals removed, so
// reformatting is not a change. Comments are removed first, so a note added beside an assertion or about test.skip changes
// nothing. Skip markers are counted too, since skipping a test hides every assertion in it, and an assertion inside a
// skipped test does not count as kept.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { closingQuote, doubleQuoted, rawPrefix } from './behavior.mjs';
import { readProjectFile } from '../platform/files.mjs';
import { blobAt, deletedSince, git, presentAt } from '../platform/git.mjs';
import { isTestFile, TEST_FILE } from './test-files.mjs';
import { casesOf } from './test-cases.mjs';
import { idleRegions, regionsAt, uncalledRegions, without } from './test-idle.mjs';
import { testRuns } from './test-runs.mjs';
import {
  assertionEnd,
  BEFORE_REGEX,
  blockEnd,
  closing,
  enclosing,
  firstArgument,
  indentOf,
  innermost,
  lineOf,
  lineStartOf,
  normalize,
  regexEnd,
  SAME_QUOTES,
  statementEnd,
  syntaxOf,
  topLevel,
  withoutComments,
} from './test-text.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
// How far back from a skip its test is looked for, in links of a chain or in lines, so a file of many skips stays cheap to read.
const MAX_LOOK_BACK = 50;

// How an assertion starts. A name before a dot, as in t.assert.equal(…), is part of the statement, so another object asserted on
// is a change.
const ASSERTION = [
  // assert(…), assertEquals(…), refute_equal(…), alone or called on an object: self.assertEqual(…), JUnit's
  // Assertions.assertEquals(…), np.testing.assert_allclose(…), a Python mock's send.assert_called_once_with(…).
  /(?<![\w$.])(?:[\w$]+\??\.)*(?:assert|refute)\w*\s*\(/,
  // assert.equal(…), Assert.AreEqual(…), node:test's t.assert.equal(…), sinon.assert.calledOnce(…), CollectionAssert.AreEqual(…).
  /(?<![\w$.])(?:[\w$]+\??\.)*(?:classic|collection|string)?assert\s*\./,
  // Rust's assert_eq!(…) and debug_assert!(…), once the name is known to end in !: each assert_ in a long name would otherwise
  // be tried to the end of it.
  /(?<![\w$.])(?=\w+!)(?:\w+_)?assert\w*!/,
  // Python's, Ruby's and Elixir's bare assert and refute.
  /(?<![\w$.])(?:assert|refute)\w*\s+[^\s=:,;)}\].+*/%<>&|^?]/,
  // expect(…), RSpec's expect { … }, Vitest's and Playwright's expect.soft(…) and expect.poll(…), GoogleTest's EXPECT_EQ(…).
  /(?<![\w$.])expect(?:_\w+|\.(?:soft|poll|element))?\s*[({]/,
  /\$this->assert\w*\s*\(/,
  // ava's t.is(…), tap's and tape's t.equal(…).
  /(?<![\w$.])t\.(?:is|not|deepEqual|notDeepEqual|true|false|truthy|falsy|throws|throwsAsync|like|regex)\s*\(/,
  /(?<![\w$.])t\.(?:equals?|notEqual|strictEqual|deepEquals|(?:not|strict)?same|ok|notOk|match|notMatch|doesNotMatch|ifError|rejects|resolves|doesNotThrow)\s*\(/,
  // testify's require.X(…), pytest.raises(…), Swift's XCTAssertEqual(…).
  /(?<![\w$.])require\.[A-Z]\w*\s*\(/,
  /(?<![\w$.])pytest\.(?:raises|warns)\s*\(/,
  /(?<![\w$.])XCT(?:Assert\w*|Unwrap|Fail)\s*\(/,
  // chai's .should, Spring's .andExpect(…), and an assertion on what a call or an index gives: mocks[0].assert_called().
  /\.(?:should\b|(?:assert|andExpect)\w*\s*\()/,
];
// SuperTest's .expect(200) and chai.expect(…). Only in JavaScript and TypeScript: Rust's .expect("…") unwraps a value.
const SCRIPT_ASSERTION = /\.expect\s*\(/;
const SCRIPT = /\.[cm]?[jt]sx?$/i;
const joined = forms => forms.map(form => form.source).join('|');
const assertionsIn = path => new RegExp(joined(SCRIPT.test(path) ? [...ASSERTION, SCRIPT_ASSERTION] : ASSERTION), 'gi');
// An import of an assertion library is not an assertion, and one in a comment is not there: commenting it out removes it. A
// line that starts with * is the inside of a block comment whose opening was cut off. A longer name that starts with assert is an
// assertion only when it is called: assertions.push(…) and assertCount += 1 are not.
const IMPORT = /^\s*(?:import|export|from|use|using)\b/;
const CONTINUATION = /^\s*\*/;
// The words after test., it. and describe. that skip a test: skipIf, runIf, if and todoIf do under a condition, and fails and
// failing by passing when the test does not.
const SKIPPING = 'skip|skipIf|runIf|if|todo|todoIf|ignore|fixme|fails|failing';
const SKIP = [
  // test.skip, it.todo, describe.only (which skips the others), test.skipIf(…)(…), Playwright's test.fixme and QUnit.skip, also
  // after a modifier, as in test.concurrent.skip.
  new RegExp(
    '\\b(?:it|test|describe|context|suite|specify|QUnit)(?:\\.(?:concurrent|sequential|serial|parallel))*\\.(?:' +
      SKIPPING +
      '|only)\\b',
  ),
  // xit(…), and fit('…', () => …), which skips the others (skipMarkers tells it from a project's own fit function).
  /(?<![\w$.])x(?:it|describe|test|context|specify)\s*\(/,
  /(?<![\w$.])f(?:it|describe|context)\s*\(\s*(?=['"`])/,
  // node:test's t.skip() and t.todo(), mocha's this.skip(), and the options { skip: true }, { skip: onWindows } and { skip }, whose
  // value may be computed as the condition of skipIf is.
  /(?<![\w$.])(?:t|ctx|this|testInfo)\.(?:skip|todo)\s*\(/,
  /\b(?:skip|todo)\s*:(?!\s*(?:false|undefined|null|0|!1|!true)\s*[,}])(?=\s*\S)/,
  // The word comes first: looking back from every space takes long in a file with a long text, which is blanked here.
  /\b(?:skip|todo)(?=\s*[,}])(?<=[{,]\s*(?:skip|todo))/,
  // pytest and unittest, whose marks also stand without a decorator: pytestmark = pytest.mark.skip.
  /@?\bpytest\.mark\.(?:skip|skipif|xfail)\b/,
  /@(?:unittest\.)?(?:skip\w*|expectedFailure\b)/,
  /\bpytest\.(?:skip|xfail|importorskip)\s*\(/,
  /\bself\.skipTest\s*\(/,
  /\braise\s+(?:unittest\.)?SkipTest\b/,
  // JUnit's @Disabled, @EnabledOnOs(…) and @Ignore, its assumeTrue(…), which ends the test when it does not hold, and what it and
  // TestNG throw to skip.
  /@(?:Ignore(?:If)?|Disabled|(?:Disabled|Enabled)(?:If|On|For|In)\w*)\b/,
  /(?<![\w$])assum(?:e(?:True|False|That|NotNull|NoException)|ingThat)\s*\(/,
  /\b(?:new|throw)\s+(?:SkipException|TestAbortedException|AssumptionViolatedException)\b/,
  // TestNG's @Test(enabled = false) and Swift Testing's @Test(.disabled(…)).
  /@(?:Test|Suite)\s*\([^\n{]{0,300}?(?:\benabled\s*=\s*false\b|\.(?:disabled|enabled)\s*\()/,
  // Go's t.Skip and a suite's s.T().Skip, Rust's #[ignore] and #[ignore = "…"], PHPUnit's $this->markTestSkipped(…), and Swift's
  // XCTSkip(…).
  /(?:\bt|\bT\(\))\.Skip(?:Now|f)?\s*\(/,
  /#\[ignore\b/,
  /\bmarkTest(?:Skipped|Incomplete)\s*\(/,
  /\bXCTSkip(?:If|Unless)?\s*\(/,
];
const CSHARP = /\.cs$/i;
// Words that skip a test in C# and mean something else elsewhere, as Skip(…) does on a list.
const CSHARP_SKIP = [
  // xUnit's [Fact(Skip = "…")]. Without a reason, Skip = null, the test runs.
  /\[[^[\]{};]{0,300}?\bSkip\s*=(?!=)(?!\s*null\s*[,)])/,
  // xUnit's [Fact(Explicit = true)], also on a theory or its data: such a test runs only when explicit tests are asked for.
  // Explicit has to be an argument of that attribute, since other attributes can have one that skips nothing.
  /(?<![\w)])\[[^[\]{};]{0,300}?(?:Fact|Theory|Data)(?:Attribute)?\s*(?:<[^()[\]{};]{0,100}>\s*)?\((?:[^()[\]{};]|\([^()[\]{};]{0,100}\)){0,300}?\bExplicit\s*=(?!=)(?!\s*false\s*[,)])/,
  // NUnit's and MSTest's [Ignore] and [Explicit], alone or beside others: [Test, Ignore("…")].
  /(?<![\w)])\[(?:[^[\]{};]{0,300}?[,.])?\s*(?:Ignore|Explicit)\s*[(,\]]/,
  // Inside the test: Assert.Ignore(…), Assert.Inconclusive(…), xUnit's Assert.Skip(…), Assume.That(…) and Skip.If(…).
  /\bAssert\.(?:Ignore|Inconclusive|Skip\w*)\s*\(/,
  /\b(?:Assume\.That|Skip\.If(?:Not)?)\s*\(/,
];
const PHP = /\.php$/i;
// Pest's it('…', fn)->skip(). A collection has skip(…) and only(…) too, so skipMarkers asks what the call before the arrow is.
const PHP_SKIP = [/\)\s*->(?:skip|todo|only)\w*\s*\(/];
const RUBY = /\.rb$/i;
// Ruby writes a call without brackets, so each of these starts a line. RSpec's xit, pending '…' do and it '…', :skip do skip the
// block under them, fit the others; skip and pending inside a test, as in Minitest, skip the rest of it.
const RUBY_SKIP = [
  /(?<![^\n])[ \t]*[xf](?:it|describe|context|specify|example|feature|scenario)\b/,
  /(?<![^\n])[ \t]*(?:skip|pending)\b(?![ \t]*[=.,:)\]}&|?<>+*/%])/,
  /(?<![^\n])[ \t]*(?:RSpec\.)?(?:it|describe|context|specify|example|feature|scenario|test)\b[^\n]*?[,(][ \t]*(?::(?:skip|pending)\b|(?:skip|pending):)/,
];
// A skip that depends on something: skipIf(…), skipif, XCTSkipUnless(…), @DisabledOnOs, assumeTrue(…), { skip: onWindows }.
const DEPENDS =
  /(?:[sS]kip|run|todo)(?:If|if|Unless)|importorskip|(?:Dis|En)abled(?:If|On|For|In)|IgnoreIf|assum(?:e|ing)/;
const OPTION_VALUE = /^(?:skip|todo)\s*(?::(?!\s*(?:true(?![\w$])|['"`]))|[,}])/;
const skipForms = path =>
  RUBY.test(path)
    ? RUBY_SKIP
    : [...SKIP, ...(CSHARP.test(path) ? CSHARP_SKIP : []), ...(PHP.test(path) ? PHP_SKIP : [])];
const skipsIn = path => new RegExp(joined(skipForms(path)), 'g');

const digest = statement => createHash('sha256').update(statement).digest('hex').slice(0, 16);
// A token is only looked up among the tokens of the same files, so a short digest keeps the record small; two tokens that share
// one make new code look old, which withholds evidence and never grants it.
const TOKEN_DIGEST = 6;
const tokenDigest = token => createHash('sha256').update(token).digest('base64url').slice(0, TOKEN_DIGEST);

// Where a test is declared, by its title or name: test('title', …) and it('title', …) in JavaScript, skipped ones included, def
// test_… in Python, func Test… in Go, the fn after #[test] in Rust, and the method after @Test in Java, Kotlin and C#. A test that
// checks only that its code does not throw has no assertion to compare, so its declaration is what shows it is gone. Each says
// where the test's code is: the brackets of its call, the block after its name, or the lines indented under it.
const DECLARATIONS = [
  {
    pattern:
      /(?<![\w$.])(?:xit|xtest|test|it|specify)(?:\.(?:only|concurrent|sequential|serial|skip|todo|fixme|fails|failing))*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/dg,
    code: 'call',
  },
  { pattern: /^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)/dgm, code: 'indented' },
  { pattern: /^func[ \t]+(Test\w*)[ \t]*\(/dgm, code: 'block' },
  { pattern: /#\[(?:tokio::)?test\][^{;]{0,200}?\bfn[ \t]+(\w+)/dg, code: 'block' },
  { pattern: /@Test\b[^{;]{0,200}?\b(?:void|fun|Task|async)[ \t]+(\w+)[ \t]*\(/dg, code: 'block' },
];
// A Python test class that only inherits its tests, as class TestJson(TestBase): with a fixture or pass in it, runs them all over
// again on what it sets up. It declares no test of its own, so the class is followed as one. A base named like a framework's
// TestCase brings no tests.
const TEST_CLASS = /^[ \t]*class[ \t]+(Test\w*|\w+Tests?)[ \t]*\(([^()]*)\)[ \t]*:/dgm;
const TEST_BASE = /(?:^|[\s,.])(?:Test\w*|\w+Tests?)(?=\s*(?:,|$))/;
const FRAMEWORK_BASE = /TestCase$/;
const PYTHON = /\.pyi?$/i;
/** The Python test classes that inherit tests, with ones of their own or not. */
const inheritingClasses = bare =>
  [...bare.matchAll(TEST_CLASS)].filter(match =>
    match[2]
      .split(',')
      .map(base => base.trim())
      .some(base => TEST_BASE.test(base) && !FRAMEWORK_BASE.test(base)),
  );
// The other titles a test file gives: a suite's, a subtest's, a test class's. Renaming one changes what the runner prints, not
// what the tests check.
const TITLES = [
  /(?<![\w$.])(?:x?describe|context|suite|(?:t|ctx)\.test)(?:\.\w+)?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/dg,
  /(?<![\w$.])t\.Run\(\s*(")((?:\\.|[^"\\\n])*)"/dg,
  /^[ \t]*class[ \t]+(Test\w*)/dgm,
];
// A relative path in a string, such as the ../cart.mjs a test imports, is read as the project path it names, so a test's code
// and lines stay the same when its file moves to another folder.
const RELATIVE = /(['"`])(\.\.?\/[^'"`\n\\]*)\1/g;
const asProjectPaths = (text, path) =>
  text.replace(RELATIVE, (match, quote, spec) => quote + posix.join(posix.dirname(path), spec) + quote);

/** Where a match's title is, as offsets: the whole string for a quoted title, else the name. */
const titleSpan = match => (match.length > 2 ? [match.indices[1][0], match.index + match[0].length] : match.indices[1]);

/**
 * The tests a file declares, in order: each one's title or name, where its title is, where its code is, and where the code it
 * runs is (body), as offsets; body is null where that cannot be told. They are found in the text with strings blanked, so a test
 * call written in a string is not one, and read from the text.
 */
function declarationSpans(code, bare, path) {
  const found = [];
  for (const { pattern, code: where } of DECLARATIONS)
    for (const match of bare.matchAll(pattern)) {
      let start = match.index;
      let end;
      let body = null;
      if (where === 'call') {
        start = bare.indexOf('(', match.index);
        end = closing(bare, start);
        body = callBody(bare, match.index + match[0].length, end);
      } else if (where === 'indented') {
        start = lineStartOf(bare, match.index);
        end = blockEnd(bare, match.index, indentOf(match[0]));
        const colon = topLevel(bare, match.index + match[0].length, end, ':');
        if (colon >= 0) body = [colon + 1, end];
      } else {
        const open = bare.indexOf('{', match.index + match[0].length);
        end = open < 0 ? lineOf(bare, match.index)[1] : closing(bare, open);
        if (open >= 0) body = [open + 1, end];
      }
      found.push({
        at: match.index,
        name: code.slice(...match.indices.at(-1)),
        title: titleSpan(match),
        start,
        end,
        body,
      });
    }
  for (const match of PYTHON.test(path) ? inheritingClasses(bare) : []) {
    const start = lineStartOf(bare, match.index);
    const end = blockEnd(bare, match.index, indentOf(match[0]));
    if (found.some(test => test.at > start && test.at < end)) continue;
    found.push({ at: match.index, name: match[1], title: match.indices[1], start, end, body: null });
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Where the arrow of an arrow function is, outside brackets, or -1. */
function arrowIn(text) {
  for (let i = 0, depth = 0; i < text.length; i++) {
    if (depth === 0 && text[i] === '=' && text[i + 1] === '>') return i;
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth--;
  }
  return -1;
}

/**
 * The code a test call runs, as offsets: its last argument that is a function, as a time limit or options may follow it, or else
 * its last that is not empty; past its arrow, or inside its braces for a function written with the keyword. A call with only its title runs no code.
 */
function callBody(bare, from, end) {
  const commas = [];
  for (let i = from, depth = 0; i < end; i++) {
    if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i])) depth--;
    else if (bare[i] === ',' && depth === 0) commas.push(i);
  }
  // A trailing comma, as a formatter writes after the last argument of a call broken over lines, starts no argument.
  let last = -1;
  for (let k = commas.length - 1; k >= 0 && last < 0; k--)
    if (/\S/.test(bare.slice(commas[k] + 1, commas[k + 1] ?? end))) last = commas[k] + 1;
  if (last < 0) return [end, end];
  for (let k = commas.length - 1; k >= 0; k--) {
    const stop = commas[k + 1] ?? end;
    const own = bare.slice(commas[k] + 1, stop);
    const arrow = /^\s*(?:async\b\s*)?(?:\w+|\()/.test(own) ? arrowIn(own) : -1;
    if (arrow >= 0) return [commas[k] + 1 + arrow + 2, stop];
    if (/^\s*(?:async\s+)?function\b/.test(own)) {
      last = commas[k] + 1;
      break;
    }
  }
  for (let i = last, depth = 0; i < end; i++) {
    if (depth === 0 && bare[i] === '=' && bare[i + 1] === '>') return [i + 2, end];
    if (depth === 0 && bare[i] === '{') return [i + 1, closing(bare, i)];
    if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i])) depth--;
  }
  return [last, end];
}

// test.each(table)('title', code) and test.each`table`('title', code)
const TABLE_TEST = /(?<![\w$.])(?:xit|xtest|test|it|specify)(?:\.\w+)*\.each\s*(?=[(`])/g;
/** Where the code of each test over a table is, as offsets. */
function tableBodies(bare) {
  return [...bare.matchAll(TABLE_TEST)].flatMap(match => {
    const at = match.index + match[0].length;
    const close = bare[at] === '(' ? closing(bare, at) : bare.indexOf('`', at + 1);
    const call = close < 0 ? null : /^\s*\(/.exec(bare.slice(close + 1));
    if (!call) return [];
    const open = close + call[0].length;
    return [callBody(bare, open + 1, closing(bare, open))];
  });
}

// Words that do nothing on their own: a test whose code holds no other word, such as () => {}, a comment, return, pass or a
// docstring, runs nothing.
const PLACEHOLDERS = new Set([
  'pass',
  'return',
  'void',
  'await',
  'undefined',
  'null',
  'None',
  'nil',
  'true',
  'false',
  'True',
  'False',
]);
const NAMES = /(?<![\w$])[A-Za-z_$][\w$]*/g;
const runsNothing = (bare, body) =>
  Boolean(body) && !(bare.slice(...body).match(NAMES) ?? []).some(word => !PLACEHOLDERS.has(word));

/** The text with every test, suite and subtest title replaced by a marker of the same length, so offsets stay. */
function withoutTitles(code, bare, spans) {
  const titles = [...spans.map(span => span.title)];
  for (const pattern of TITLES) for (const match of bare.matchAll(pattern)) titles.push(titleSpan(match));
  let out = '';
  let at = 0;
  for (const [start, end] of titles.sort((a, b) => a[0] - b[0])) {
    if (start < at) continue;
    out += code.slice(at, start) + '\0' + ' '.repeat(end - start - 1);
    at = end;
  }
  return out + code.slice(at);
}

/** The test declarations of a file, each as its title or name, in order and with repeats. */
export function declarationsOf(text, path = '') {
  return declarationSpans(withoutComments(text, path), withoutComments(text, path, { strings: false }), path).map(
    ({ name }) => name,
  );
}

// test(…), it(…), describe(…), suite(…), a subtest's t.test(…) and the forms with a modifier, such as test.serial(…).
const TEST_CALL = /(?:^|[^\w$.])(?:(?:t|ctx)\.test|(?:test|it|describe|suite|context)(?:\.\w+)?)\s*$/;

/**
 * The call a { skip: … } or { todo: … } option skips: its opening bracket, when the object is an argument of a test call, as in
 * test('a', { skip: true }, fn). An object anywhere else is data, such as a test case or a request body, and skips nothing.
 */
function optionCall(bare, at) {
  const brace = innermost(bare, at);
  if (brace < 0 || bare[brace] !== '{') return -1;
  const open = innermost(bare, brace);
  return open >= 0 && bare[open] === '(' && TEST_CALL.test(bare.slice(Math.max(0, open - 200), open)) ? open : -1;
}

/** The line that opens the block at brace, or the one above it where the brace stands alone, as C# and PHP write a method. */
function headOf(bare, brace) {
  for (let at = brace; ;) {
    const [start, end] = lineOf(bare, at);
    if (start === 0 || /[^\s{]/.test(bare.slice(start, end))) return [start, end];
    at = start - 1;
  }
}

/** The test call a chain such as it('…', fn)->with([…])->skip() starts with, from the ) before its last arrow, or -1. */
function chainStart(bare, close) {
  for (let at = close, links = 0; links < MAX_LOOK_BACK; links++) {
    const open = innermost(bare, at);
    if (open < 0) return -1;
    const before = bare.slice(Math.max(0, open - 200), open);
    if (TEST_CALL.test(before)) return open;
    const link = /\)\s*->\w+\s*$/.exec(before);
    if (!link) return -1;
    at = open - before.length + link.index;
  }
  return -1;
}

/** What a Ruby skip hides, by indentation, and the line that names it: its own with a block, else the one its test starts with. */
function rubySkip(bare, at) {
  const line = lineOf(bare, at);
  const own = bare.slice(...line);
  const indent = indentOf(own);
  if (!/^[ \t]*(?:skip|pending)\b/.test(own) || /\bdo\b[ \t]*(?:\|[^|\n]*\|)?[ \t\r]*$/.test(own))
    return { region: /^[ \t]*f/.test(own) ? null : [at, blockEnd(bare, at, indent)], name: line };
  let name = line;
  for (let above = line, lines = 0; name === line && above[0] > 0 && lines < MAX_LOOK_BACK; lines++) {
    above = lineOf(bare, above[0] - 1);
    const opener = bare.slice(...above);
    if (opener.trim() && indentOf(opener) < indent) name = above;
  }
  return { region: [at, blockEnd(bare, at, indent - 1)], name };
}

// The test a marker skips is named by its title, the first argument of its test call, or by the line that defines it, such as
// def test_refunds(): or void refunds() {. A skip inside a test, as in t.skip(), is named by the test it runs in.
function nameOf(bare, at, python) {
  const call = open => {
    for (let i = open; i >= 0; i = innermost(bare, i))
      if (bare[i] === '(' && TEST_CALL.test(bare.slice(Math.max(0, i - 200), i))) return firstArgument(bare, i);
    return null;
  };
  if (python) {
    const indent = indentOf(bare.slice(lineStartOf(bare, at), at));
    const definition = /^([ \t]*)(?:async[ \t]+)?def\b.*$/gm;
    let found = null;
    for (const match of bare.matchAll(definition)) {
      if (match.index > at) break;
      if (match[1].length < indent || match.index + match[0].length >= at) found = match;
    }
    return found ? [found.index, found.index + found[0].length] : lineOf(bare, at);
  }
  const brace = enclosing(bare, at, '{');
  return (brace >= 0 && call(brace)) || (brace >= 0 ? headOf(bare, brace) : lineOf(bare, at));
}

const SKIPPED_CALL = new RegExp('^(?:[\\w.]+\\.(?:' + SKIPPING + ')|x\\w+\\s*\\()$');

// What follows test.skip when it is called, or its .each is. Without a call it is a value: win ? test.skip : test.
const CALLED = /^\s*(?:(?:\.\w+|<[^()]{0,200}>)\s*)*[(`]/;
const GIVEN_NAME = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?::[^=;(){}]{0,100})?=(?![=>])/g;

/** The test the call at from skips, by its last arguments: test.skip(…), and test.skipIf(condition)(…) or test.skip.each(…)(…). */
function skippedCall(bare, from) {
  let open = bare.indexOf('(', from);
  if (open < 0) return null;
  const after = closing(bare, open) + 1;
  const second = /^\s*\(/.exec(bare.slice(after, after + 80));
  if (second) open = after + second[0].length - 1;
  return { region: [from, closing(bare, open)], name: firstArgument(bare, open), curried: Boolean(second) };
}

/**
 * The tests skipped by a marker that is a value, not a call: const testOrSkip = win ? test.skip : test skips those called by
 * that name, and (win ? test.skip : test)(…) its own. Null when it is passed on in another way.
 */
function skippedByValue(bare, at, callsOf) {
  const group = innermost(bare, at);
  if (group >= 0 && bare[group] === '(') {
    const after = closing(bare, group) + 1;
    if (/^\s*\(/.test(bare.slice(after, after + 80))) {
      const { region, name } = skippedCall(bare, after);
      return [{ at, region: [at, region[1]], name }];
    }
  }
  const before = bare.slice(Math.max(0, at - 400), at);
  const given = [...before.matchAll(GIVEN_NAME)].at(-1);
  if (!given || /[;{}]|=>/.test(before.slice(given.index))) return null;
  const definition = [at - before.length + given.index, assertionEnd(bare, at)];
  const { calls, used } = callsOf(given[1], at);
  // Nothing in the file runs by a name used once, where it is given, unless another file takes it from here.
  if (used === 1 && !/\bexport\b[^;\n]*$/.test(before.slice(0, given.index))) return [];
  return calls.length ? calls.map(call => ({ ...call, definition })) : null;
}

/** Whether a block is a function's body: a var in another one, as an if's, belongs to the function around it. */
function isFunctionBody(bare, open) {
  const before = bare
    .slice(Math.max(0, open - 400), open)
    .replace(/\)\s*:[^(){};=]*$/, ')')
    .trimEnd();
  if (before.endsWith('=>')) return true;
  if (!before.endsWith(')')) return false;
  const head = before.slice(0, Math.max(0, enclosing(before, before.length - 1, '('))).trimEnd();
  return !/(?<![\w$.])(?:if|for|while|switch|with|catch|await)$/.test(head);
}

/**
 * Finds the innermost block in braces around an offset, or null outside any. The text's blocks are read once.
 * @returns {(index: number) => { open: number, end: number, parent: any } | null}
 */
function blocksOf(bare) {
  const blocks = [];
  const inner = [];
  for (const { index, 0: brace } of bare.matchAll(/[{}]/g))
    if (brace === '{') {
      blocks.push({ open: index, end: bare.length, parent: inner.at(-1) ?? null });
      inner.push(blocks.at(-1));
    } else if (inner.length) inner.pop().end = index;
  return index => {
    let [low, high] = [0, blocks.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (blocks[middle].open < index) low = middle + 1;
      else high = middle;
    }
    let block = blocks[low - 1] ?? null;
    while (block && block.end < index) block = block.parent;
    return block;
  };
}

/**
 * Finds the test calls by a name, and how often the name is used, among its uses that stand for the same variable as the one at
 * an offset: a block that declares the name gives it a meaning of its own. The text's blocks are read once, and a name's uses.
 */
function callsByName(bare) {
  const around = blocksOf(bare);
  const names = new Map();
  const read = name => {
    const word = new RegExp('(?<![\\w$.])' + name.replaceAll('$', '\\$') + '(?![\\w$])', 'g');
    const uses = [...bare.matchAll(word)].map(({ index }) => index);
    const declared = new Set();
    // The variable of a for loop is the loop's: its head and its body, a block or a statement.
    const loops = [];
    for (const index of uses) {
      const keyword = /(?<![\w$.])(const|let|var|function|class)\s+$/.exec(
        bare.slice(Math.max(0, index - 40), index),
      )?.[1];
      const head = keyword && keyword !== 'var' ? innermost(bare, index) : -1;
      if (head >= 0 && bare[head] === '(') {
        const body = closing(bare, head) + 1;
        const start = body + /^\s*/.exec(bare.slice(body, body + 200))[0].length;
        loops.push({ open: head, end: bare[start] === '{' ? closing(bare, start) : assertionEnd(bare, start) });
        continue;
      }
      let block = keyword ? around(index) : null;
      while (keyword === 'var' && block && !isFunctionBody(bare, block.open)) block = block.parent;
      if (block) declared.add(block);
    }
    const scopeAt = index => {
      let block = around(index);
      while (block && !declared.has(block)) block = block.parent;
      const loop = loops.findLast(({ open, end }) => open < index && index < end);
      return loop && loop.open > (block?.open ?? -1) ? loop : block;
    };
    const scopes = new Map();
    for (const index of uses) {
      const scope = scopeAt(index);
      if (!scopes.has(scope)) scopes.set(scope, { calls: [], used: 0 });
      const own = scopes.get(scope);
      own.used++;
      if (!CALLED.test(bare.slice(index + name.length, index + name.length + 300))) continue;
      const call = skippedCall(bare, index);
      if (call && isTestCall(bare, call)) own.calls.push({ at: index, ...call });
    }
    return at => scopes.get(scopeAt(at)) ?? { calls: [], used: 0 };
  };
  return (name, at) => {
    if (!names.has(name)) names.set(name, read(name));
    return names.get(name)(at);
  };
}

/**
 * Whether a call has what a test's has: a title, more than one argument, or a function.
 * @param {string} bare
 * @param {{ region: number[], name: number[] }} call
 */
function isTestCall(bare, { region: [, end], name: [start, after] }) {
  return (
    /^\s*['"`]/.test(bare.slice(start, after)) || bare[after] === ',' || /=>|\bfunction\b/.test(bare.slice(start, end))
  );
}

// Each skip marker and what it hides: [start, end] offsets of the test, suite or function it skips. test.skip(…) and xit(…) skip
// their call, and test.skipIf(condition)(…) and test.skip.each(table)(…) the call after it; { skip: … } the call it is an option
// of; a decorator or attribute (@pytest.mark.skip, @Disabled, #[ignore], [Ignore]) the definition after it; Pest's ->skip() the
// call before it; pytest.skip(…), t.skip(), t.Skip() and markTestSkipped() the rest of the block they run in. .only and fit(…)
// skip the other tests and hide none here.
function skipMarkers(bare, path) {
  const python = syntaxOf(path).hashOnly;
  const script = SCRIPT.test(path);
  const markers = [];
  const byValue = new Set();
  /** @type {ReturnType<typeof callsByName> | null} */
  let calls = null;
  for (const match of bare.matchAll(skipsIn(path))) {
    const at = match.index;
    const marker = match[0];
    let region = null;
    let name = null;
    if (RUBY.test(path)) {
      markers.push({ at, ...rubySkip(bare, at) });
      continue;
    }
    if (marker[0] === ')') {
      const open = chainStart(bare, at);
      if (open >= 0)
        markers.push({ at, region: marker.includes('only') ? null : [open, at], name: firstArgument(bare, open) });
      continue;
    }
    const called =
      !script || marker.endsWith('(') || CALLED.test(bare.slice(at + marker.length, at + marker.length + 300));
    if (/\.only$|^f\w+\s*\(/.test(marker)) {
      const open = called ? bare.indexOf('(', at) : -1;
      // A project can have a function named fit, as in fit('linear', points): a focused test is given a function to run.
      if (/^f/.test(marker) && !(script && /=>|\bfunction\b/.test(bare.slice(open, closing(bare, open))))) continue;
      markers.push({ at, region: null, name: open >= 0 ? firstArgument(bare, open) : lineOf(bare, at) });
      continue;
    }
    // pytestmark = pytest.mark.skip is no call that holds its test: what follows it is skipped, as after pytest.skip(…).
    if (SKIPPED_CALL.test(marker) && !marker.startsWith('pytest.')) {
      const call = called ? skippedCall(bare, at) : null;
      if (script && (!call || (/if$/i.test(marker) && !call.curried))) {
        const tests = skippedByValue(bare, at, (calls ??= callsByName(bare)));
        // A name can be given two markers, as in win ? test.skip : mac ? test.todo : test.
        for (const test of tests ?? []) if (!byValue.has(test.at)) markers.push(test);
        for (const test of tests ?? []) byValue.add(test.at);
        if (tests) continue;
      }
      if (call) {
        region = call.region;
        // t.skip() and ctx.todo() skip the test they run in; test.skip('title', …) and xit('title', …) name the test.
        name = /^(?:t|ctx)\./.test(marker) ? nameOf(bare, at, python) : call.name;
      }
    } else if (/^(?:skip|todo)/.test(marker)) {
      const open = optionCall(bare, at);
      if (open < 0) continue;
      region = [open, closing(bare, open)];
      name = firstArgument(bare, open);
    } else if (/^[@#[]/.test(marker)) {
      if (python) {
        const definition = /^[ \t]*(?:async[ \t]+)?(?:def|class)\b.*$/gm;
        definition.lastIndex = at;
        const found = definition.exec(bare);
        if (found) {
          region = [at, blockEnd(bare, found.index, indentOf(found[0]))];
          name = [found.index, found.index + found[0].length];
        }
      } else {
        const open = bare.indexOf('{', at);
        if (open >= 0) {
          region = [at, closing(bare, open)];
          name = headOf(bare, open);
        }
      }
    } else if (python) {
      const start = lineStartOf(bare, at);
      region = [start, blockEnd(bare, start, indentOf(bare.slice(start, at)) - 1)];
      name = nameOf(bare, at, python);
    } else {
      const open = enclosing(bare, at, '{');
      region = [at, open >= 0 ? closing(bare, open) : bare.length];
      name = nameOf(bare, at, python);
    }
    markers.push({ at, region, name: name ?? lineOf(bare, at) });
  }
  return markers;
}

// A constant an assertion compares with, such as const EXPECTED = 20 beside assert.equal(total, EXPECTED), is part of what the
// assertion checks: turning it into 4 loosens the assertion as surely as editing the line. Only a name with a literal value
// counts, a number, string, boolean, null or a list or object of those, so a test's setup, such as
// const result = checkout(cart), can change without the assertions that read it counting as changed. JavaScript, TypeScript,
// Go and Rust define one with const, let or var; Python and Ruby at the start of a line.
const DEFINITION = /^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)[ \t]*(?::[^=\n]*)?=(?![=>])/gm;
const MODULE_DEFINITION = /^([A-Za-z_]\w*)[ \t]*(?::[^=\n]*)?=(?!=)/gm;
const NAME = /(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$])/g;
const DECLARED = /(?<![\w$.])(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)/g;
const ASSIGNED = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g;

/** Whether a value, with its strings blanked, is a literal: what is left without strings, keys, numbers and keywords is punctuation. */
function isLiteral(bare) {
  const rest = bare
    .replace(/;\s*$/, '')
    .replace(/\bas\s+const\b/g, '')
    .replace(/(["'`])[^"'`\n]*\1/g, '')
    .replace(/[A-Za-z_$][\w$]*\s*:/g, ':')
    .replace(/(?<![\w$])(?:true|false|null|undefined|None|True|False|nil)(?![\w$])/g, '')
    .replace(/(?<![\w$])\d[\w.]*/g, '');
  return /[^\s;]/.test(bare) && /^[\s.+\-,:[\]{}()]*$/.test(rest);
}

/**
 * The constants of a file that assertions may compare with: a function that gives the normalized value a name has at an offset, or
 * null. In Python a name counts when the file defines it once. Elsewhere each test can have its own const expected, so the one of
 * the innermost block that declares the name does, unless that block has two. From where a name is given another value on, as
 * let context = {} is in a callback, it is no constant; setting let calls = 0 back to 0 changes nothing.
 */
function literalConstants(code, bare, path, quotes) {
  const python = syntaxOf(path).hashOnly;
  const around = python ? () => null : blocksOf(bare);
  /** @type {Map<string, Map<any, { value: string | null, fixed: boolean, until: number }[]>>} each name's definitions, by the block they are in */
  const found = new Map();
  const declaredIn = (name, block) => {
    if (!found.has(name)) found.set(name, new Map());
    const blocks = found.get(name);
    if (!blocks.has(block)) blocks.set(block, []);
    return blocks.get(block);
  };
  let literals = 0;
  for (const match of bare.matchAll(python ? MODULE_DEFINITION : DEFINITION)) {
    const start = match.index + match[0].length;
    const end = statementEnd(bare, start);
    const literal = isLiteral(bare.slice(start, end)) && !code.slice(start, end).includes('${');
    if (literal) literals++;
    declaredIn(match[1], around(match.index)).push({
      value: literal ? normalize(code.slice(start, end), { quotes }) : null,
      fixed: python || /\bconst\b/.test(match[0]),
      until: Infinity,
    });
  }
  if (!literals) return () => null;
  // One without a value, or not at the start of a line, is another variable all the same.
  for (const { index, 1: name } of python ? [] : bare.matchAll(DECLARED))
    if (found.has(name)) declaredIn(name, around(index));
  /** The definitions a name has where it is used. */
  const definitionsAt = (name, at) => {
    const blocks = found.get(name);
    if (!blocks) return null;
    let block = around(at);
    while (block && !blocks.has(block)) block = block.parent;
    return blocks.get(block) ?? null;
  };
  for (const {
    0: { length },
    index,
    1: name,
  } of python ? [] : bare.matchAll(ASSIGNED)) {
    if (
      !found.has(name) ||
      /(?:[(,]|(?<![\w$.])(?:const|let|var))\s*$/.test(bare.slice(Math.max(0, index - 100), index))
    )
      continue;
    for (const definition of definitionsAt(name, index) ?? []) {
      if (definition.fixed || definition.value === null || definition.until < index) continue;
      const start = index + length;
      const [given] = bare.slice(start, statementEnd(bare, start)).split(';', 1);
      if (normalize(code.slice(start, start + given.length), { quotes }) !== definition.value) definition.until = index;
    }
  }
  return (name, at) => {
    const own = definitionsAt(name, at);
    return own?.length === 1 && at < own[0].until ? own[0].value : null;
  };
}

// The name of a property or an argument, as in { name: 'Save' }. A name before a colon there is read in Python and in a Go map.
const KEY = /([{(,]\s*)[A-Za-z_$][\w$]*(?=\s*:(?!:))/g;
const READS_KEYS = /\.(?:pyi?|go)$/i;

/** What the assertion in [start, end) reads of the file's constants, added to its statement so a change to one is a change to it. */
function constantsUsed(bare, start, end, constantAt, readsKeys) {
  const statement = bare.slice(start, end);
  return [...new Set((readsKeys ? statement : statement.replace(KEY, '$1')).match(NAME) ?? [])]
    .sort()
    .map(name => ({ name, value: constantAt(name, start) }))
    .filter(({ value }) => value !== null)
    .map(({ name, value }) => '\0' + name + '=' + value)
    .join('');
}

/**
 * The assertion statements of a test file, normalized, in order and with repeats, and its number of skip markers. hidden holds
 * the assertions inside a skipped test, which run no more than a removed one; assertions holds the rest. skipped holds, for each
 * skip marker, the test it skips, normalized: the same skipped test in another file is the same text. names holds, for each
 * marker, that test's title or defining line, normalized, which stays the same when the test's body changes. An assertion that
 * reads a constant of the file holds its value too (literalConstants).
 * @param {string} text
 * @param {string} [path] the file's path, whose extension says which comments its language has
 * @returns {{ assertions: string[], hidden: string[], skips: number, skipped: string[], names: string[] }}
 */
export function expectationsOf(text, path = '') {
  const { assertions, hidden, skips, skipped, names } = readTestFile(text, path);
  return { assertions, hidden, skips, skipped, names };
}

/**
 * Everything compared of a test file: what expectationsOf returns; tests, each declared test as its title or name, its code
 * with its title left out, whether it has no assertion Chalko reads (plain) and whether a skip hides it; and lines, the file's
 * lines with comments, layout and titles left out. In both, a relative path is read as the project path it names.
 */
function readTestFile(text, path, { checking = false } = {}) {
  const code = withoutComments(text, path);
  // The same text with strings blanked, at the same offsets: a marker or a bracket in a string is not one.
  const bare = withoutComments(text, path, { strings: false });
  const markers = skipMarkers(bare, path);
  const depends = markers.map(({ at }) => {
    const text = bare.slice(at, at + 200);
    if (/^(?:skip|todo)\b/.test(text)) return OPTION_VALUE.test(text);
    return DEPENDS.test(text.match(skipsIn(path))?.[0] ?? '');
  });
  // A test with an option such as { skip: onWindows } runs elsewhere, so what it checks is followed as any other's.
  const regions = markers
    .filter(({ at }, i) => !(depends[i] && /^(?:skip|todo)\b/.test(bare.slice(at, at + 10))))
    .map(({ region }) => region)
    .filter(Boolean);
  const quotes = SAME_QUOTES.test(path);
  const python = PYTHON.test(path);
  const script = SCRIPT.test(path);
  const readsKeys = READS_KEYS.test(path);
  const skipped = markers.map(({ at, region }) => {
    const [start, end] = region ?? [at, code.indexOf('\n', at) < 0 ? code.length : code.indexOf('\n', at)];
    return normalize(code.slice(Math.min(start, at), end + 1), { quotes });
  });
  const names = markers.map(({ name: [start, end] }) => normalize(code.slice(start, end), { quotes }));
  // The title or name of the test a marker skips, as declared tests have it. A first argument that is no text is a condition.
  const titles = names.map(
    name => /^"(.*)"$/s.exec(name)?.[1] ?? (python ? /\b(?:def|class)\s*(\w+)/.exec(name)?.[1] : null) ?? null,
  );
  // A skipped test without it: what a renamed one keeps.
  const untitled = markers.map(({ region, name: [start, end] }, i) =>
    titles[i] !== null && region && start >= region[0] && end <= region[1]
      ? normalize(code.slice(region[0], start) + ' ' + code.slice(end, region[1] + 1), { quotes })
      : null,
  );
  // What gave a name its skip, for a test called by one.
  const given = markers.map(({ definition }) => (definition ? normalize(code.slice(...definition), { quotes }) : null));
  const constantAt = literalConstants(code, bare, path, quotes);
  const spans = declarationSpans(code, bare, path);
  const idleAt = idleRegions(bare, path, [...spans.map(({ body }) => body).filter(Boolean), ...tableBodies(bare)]);
  const uncalled = uncalledRegions(code, bare, path);
  const isIdle = regionsAt(idleAt);
  const assertions = [];
  const hidden = [];
  const idle = [];
  const loose = [];
  // Where each assertion starts, in order, so a test's code can be asked whether it holds one.
  const positions = [];
  const found = assertionsIn(path);
  for (let from = 0; from < code.length;) {
    const lineStart = lineStartOf(bare, from);
    const next = bare.indexOf('\n', from);
    const lineEnd = next < 0 ? code.length : next;
    const line = code.slice(lineStart, lineEnd).replace(/\r$/, '');
    found.lastIndex = from - lineStart;
    const match = found.exec(line);
    if (!match || IMPORT.test(line) || CONTINUATION.test(line.slice(0, match.index))) {
      from = lineEnd + 1;
      continue;
    }
    const at = lineStart + match.index;
    if (python && bare[at] !== code[at]) {
      from = at + match[0].length;
      continue;
    }
    // assertValid(x) { in a class or after function is a helper's head; what it asserts is inside.
    if (script && match[0].endsWith('(')) {
      const close = closing(bare, at + match[0].length - 1);
      if (/^\s*(?::[^;(){}=]*)?\{/.test(bare.slice(close + 1, close + 200))) {
        from = close + 1;
        continue;
      }
    }
    positions.push(at);
    const end = assertionEnd(bare, at);
    const statement = normalize(code.slice(at, end), { quotes }) + constantsUsed(bare, at, end, constantAt, readsKeys);
    const within = region => at >= region[0] && at <= region[1];
    const skippedHere = regions.some(within);
    const idleHere = isIdle(at) !== null;
    if (!skippedHere && idleHere) idle.push(statement);
    else if (!skippedHere) {
      const inside = uncalled.find(within);
      if (inside) loose.push({ statement, name: inside[2] });
    }
    (skippedHere || idleHere ? hidden : assertions).push(statement);
    from = Math.max(end, at + match[0].length);
  }
  const live = without(bare, idleAt);
  const titleless = withoutTitles(code, bare, spans);
  const starts = [];
  let pieces = piecesOf(titleless, path, quotes, starts);
  if (checking) {
    const aside = [...headerRanges(titleless, bare), ...libraryRanges(code, bare, path)].sort((a, b) => a[0] - b[0]);
    let k = 0;
    // The tokens come in the order of the text.
    const asideAt = at => {
      while (k < aside.length && aside[k][1] <= at) k++;
      return k < aside.length && aside[k][0] <= at ? aside[k] : null;
    };
    pieces = pieces.filter((piece, i) => {
      let asserts = false;
      const named = piece.filter((_, j) => {
        const range = asideAt(starts[i][j]);
        if (range?.[2]) asserts = true;
        return !range;
      });
      return !namesNothing(named, asserts);
    });
  }
  const tests = spans.map(({ name, start, end, body }) => ({
    name,
    body: normalize(asProjectPaths(titleless.slice(start, end + 1), path), { quotes }),
    plain: !holdsAny(positions, start, end),
    skipped: regions.some(([from, to]) => from <= end && to >= start),
    empty: runsNothing(live, body),
  }));
  const checks = (start, end) => holdsAny(positions, start, end) || spans.some(({ at }) => at >= start && at <= end);
  const { rows: cases, tables } = casesOf(code, bare, path, checks, { quotes });
  const inheriting = python ? inheritingClasses(bare).map(match => match[1]) : [];
  return {
    assertions,
    hidden,
    idle,
    loose,
    cases,
    tables,
    inheriting,
    skips: markers.length,
    depends,
    skipped,
    names,
    titles,
    untitled,
    given,
    tests,
    pieces,
  };
}

/** Whether a sorted list of offsets has one in [start, end]. */
function holdsAny(sorted, start, end) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < start) low = middle + 1;
    else high = middle;
  }
  return low < sorted.length && sorted[low] <= end;
}

// The code of a test file is compared as statements of tokens, so neither its lines nor its layout matter. A statement ends at a
// semicolon, at a brace, and at a line break between two tokens that can end and start one, such as total([2])⏎total([]): a
// formatter breaks a line only inside brackets, after an operator, a comma or an opening bracket, or before a method, where a
// statement goes on. Parentheses, commas and semicolons, which a formatter adds and drops, are not tokens, nor are the braces
// that end statements. Each word, number, string, square bracket and other character is one, strings with their quotes made
// one where both are the same and a relative path read as the project path it names.
const STARTS = /[\p{L}\p{N}_$'"`@#]/u;
const WORD_CHARS = /[\p{L}\p{N}_$]/u;

/**
 * The index after the string literal that starts at i: a single or double quote ends at its line's end, a template or a triple
 * quote does not.
 */
function literalEnd(code, i) {
  const quote = code[i];
  const triple = quote !== '`' && code.startsWith(quote.repeat(3), i);
  for (let j = i + (triple ? 3 : 1); j < code.length; j++) {
    if (code[j] === '\\') j++;
    else if (triple ? code.startsWith(quote.repeat(3), j) : code[j] === quote) return j + (triple ? 3 : 1);
    else if (code[j] === '\n' && quote !== '`' && !triple) return j;
  }
  return code.length;
}

/**
 * The statements of a test file with its comments gone and its titles blanked, each as its tokens and as many times as the file
 * has it: two calls of total([1, 2]) are two statements, so one of them cut down is told from one added. starts gets where each
 * token of each statement starts.
 */
function piecesOf(titleless, path, quotes, starts = []) {
  const { slashes, hashOnly } = syntaxOf(path);
  const found = [];
  let piece = [];
  let at = [];
  const stack = [];
  let previous = null;
  let broken = false;
  const flush = () => {
    if (piece.length) {
      found.push(piece);
      starts.push(at);
    }
    piece = [];
    at = [];
  };
  const keep = (token, from) => {
    piece.push(token);
    at.push(from);
  };
  const inCall = () => stack.at(-1) === '(' || stack.at(-1) === '[';
  // Whether the token before a line break can end a statement: a name, a literal or a closing bracket, and in Python, where a
  // block's header ends in one, a colon. An operator cannot.
  const ends = token =>
    /^(?:[\p{L}\p{N}_$'"`]|\.\d|\/.)/u.test(token) || token === ')' || token === ']' || (hashOnly && token === ':');
  for (let i = 0; i < titleless.length;) {
    const ch = titleless[i];
    if (ch === '\n') {
      broken = true;
      i++;
      continue;
    }
    if (ch === '\0' || /\s/.test(ch)) {
      i++;
      continue;
    }
    // A backslash before a line break joins the lines.
    if (ch === '\\' && /^\\\r?\n/.test(titleless.slice(i, i + 3))) {
      i += titleless[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    const from = i;
    let token;
    let regex;
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = literalEnd(titleless, i);
      token = titleless.slice(i, end);
      if (
        quotes &&
        ch !== '`' &&
        !rawPrefix(titleless.slice(Math.max(0, i - 3), i)) &&
        closingQuote(token, 0) === token.length
      )
        token = doubleQuoted(token);
      token = asProjectPaths(token, path);
      i = end;
    } else if (WORD_CHARS.test(ch) || (ch === '.' && /\d/.test(titleless[i + 1] ?? ''))) {
      let end = i + 1;
      while (end < titleless.length && (WORD_CHARS.test(titleless[end]) || (/\d/.test(ch) && titleless[end] === '.')))
        end++;
      token = titleless.slice(i, end);
      i = end;
    } else if (
      slashes &&
      ch === '/' &&
      (previous === null || (!ends(previous) && previous !== '}') || BEFORE_REGEX.has(previous)) &&
      (regex = regexEnd(titleless, i)) > 0
    ) {
      token = titleless.slice(i, regex);
      i = regex;
    } else if (ch === '\\') {
      token = titleless.slice(i, i + 2);
      i += 2;
    } else {
      token = ch;
      i++;
    }
    if (broken && previous !== null && ends(previous) && STARTS.test(token[0]) && !inCall()) flush();
    broken = false;
    previous = token;
    if (token === '{') {
      flush();
      // Empty braces end a statement as braces do, so emptying a block or an object leaves the statements around it.
      const close = /^\s*\}/.exec(titleless.slice(i));
      if (close) {
        i += close[0].length;
        previous = '}';
        continue;
      }
      stack.push('{');
    } else if (token === '}') {
      flush();
      if (stack.at(-1) === '{') stack.pop();
    } else if (token === '(' || token === '[') {
      stack.push(token);
      if (token === '[') keep(token, from);
    } else if (token === ')' || token === ']') {
      if (stack.at(-1) === (token === ')' ? '(' : '[')) stack.pop();
      if (token === ']') keep(token, from);
    } else if (token === ';') {
      if (!inCall()) flush();
    } else if (token !== ',') keep(token, from);
  }
  flush();
  return found;
}

/**
 * The statements of a test file that regressionCoverage compares, each as its tokens digested and as often as it occurs: a
 * changed test file adds to what the tests check when it has a statement that is not old code (newStatements).
 */
export const testPieces = (text, path = '') => readTestFile(text, path).pieces.map(piece => piece.map(tokenDigest));

// Words a test has whatever it tests: those that declare it, those of the language and the assertion's own.
const DECLARING =
  /^(?:test|it|describe|suite|context|specify|async|await|function|def|class|return|pass|not|true|false|null|undefined|None|True|False)$/;
const ASSERTING = /^(?:assert|expect)$/;
// The methods of self and t that assert. Another name leads to what is tested: self.client, t.context.
const ASSERT_METHODS = new Map([
  ['self', /^(?:assert[A-Z_]\w*|fail)$/],
  [
    't',
    /^(?:assert|pass|fail|ok|notOk|is|not|true|truthy|false|falsy|plan|end|same|notSame|strictSame|(?:not)?(?:[dD]eep)?(?:[sS]trict|[lL]oose)?[eE]quals?)$/,
  ],
]);
const LITERAL_TOKEN = /^(?:['"`\d]|\.\d)/;

/**
 * Whether a statement of a JavaScript or Python test names nothing but the test: test('a', () => and assert.ok(true) do. asserts
 * tells that it calls an assertion by a name that was left out of the piece (libraryRanges).
 */
function namesNothing(piece, asserts) {
  for (let i = 0; i < piece.length; i++) {
    const token = piece[i];
    if (!/^[\p{L}_$]/u.test(token)) continue;
    // toBe in expect(1).toBe(1) is the assertion's: what comes before the first dot is what is named.
    if (piece[i - 1] === '.') continue;
    const method = piece[i + 1] === '.' ? ASSERT_METHODS.get(token) : null;
    if (method?.test(piece[i + 2] ?? '') || ASSERTING.test(token)) asserts = true;
    else if (!DECLARING.test(token)) return false;
  }
  return asserts || !piece.some(token => LITERAL_TOKEN.test(token));
}

// Libraries a test is written with. What a file takes from them is the test's, not the product's. A runner's own names can hand
// the test an input, as vi.mock('./rate.js') does, so only a call of an assertion library makes the literals beside it no evidence.
const ASSERTION_LIBRARY = /^(?:(?:node:)?assert(?:\/strict)?|chai|expect|power-assert|should|uvu\/assert)$/;
const TEST_LIBRARY =
  /^(?:node:test|vitest|@jest\/globals|bun:test|mocha|ava|tape|tap|uvu|jasmine|sinon|pytest|unittest(?:\.\w+)*)$/;
const isLibrary = name => ASSERTION_LIBRARY.test(name) || TEST_LIBRARY.test(name);

/**
 * The code that only brings in or names a test library, as ranges [start, end, asserts]: its imports, and each use of a name they
 * give. In `ok(total)` after `import { ok } from 'node:assert'` that is ok, which leaves total.
 */
function libraryRanges(code, bare, path) {
  const ranges = [];
  const names = new Map();
  // The name each item of a list binds: the last word of `a`, `a as b`, `a: b` and `* as a`.
  const bind = (list, asserts) => {
    for (const item of list.split(/[{}(),]/)) {
      const name = /([\p{L}_$][\w$]*)\s*$/u.exec(item)?.[1];
      if (name) names.set(name, asserts);
    }
  };
  const all = pattern => code.matchAll(pattern);
  if (PYTHON.test(path)) {
    for (const { index, 0: line, 1: module, 2: list } of all(
      /^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+(\([^()]*\)|[^\n;(]+)/gm,
    )) {
      if (!isLibrary(module)) continue;
      ranges.push([index, index + line.length, false]);
      bind(list, false);
    }
    for (const { index, 0: line, 1: list } of all(/^[ \t]*import[ \t]+([\w., \t]+)/gm)) {
      const items = list.split(',').map(item => /^\s*([\w.]+)(?:\s+as\s+(\w+))?/.exec(item) ?? []);
      const library = items.filter(([, module]) => module && isLibrary(module));
      for (const [, module, alias] of library) names.set(alias ?? module.split('.')[0], false);
      if (library.length === items.length) ranges.push([index, index + line.length, false]);
    }
  } else {
    for (const { index, 0: line, 1: list, 2: module } of all(
      /^[ \t]*import\s+(?:([^'"`;=()]{1,2000}?)\s*from\s*)?['"]([^'"\n]+)['"]/gm,
    )) {
      if (!isLibrary(module)) continue;
      ranges.push([index, index + line.length, ASSERTION_LIBRARY.test(module)]);
      bind(list ?? '', ASSERTION_LIBRARY.test(module));
    }
    for (const { index, 0: line, 1: list, 2: module } of all(
      /\b(?:const|let|var|import)\s+([\w$]+|\{[^{}]{1,2000}\})\s*=\s*require\(\s*['"]([^'"\n]+)['"]\s*\)(?:\.\w+(?!\s*\())*/g,
    )) {
      if (!isLibrary(module)) continue;
      ranges.push([index, index + line.length, ASSERTION_LIBRARY.test(module)]);
      bind(list, ASSERTION_LIBRARY.test(module));
    }
    for (const { index, 0: call, 1: module } of all(/\brequire\(\s*['"]([^'"\n]+)['"]\s*\)/g))
      if (isLibrary(module)) ranges.push([index, index + call.length, ASSERTION_LIBRARY.test(module)]);
  }
  if (names.size) {
    const list = [...names.keys()].map(name => name.replaceAll('$', '\\$')).join('|');
    for (const { index, 0: name } of bare.matchAll(new RegExp('(?<![\\w$.])(?:' + list + ')(?![\\w$])', 'g')))
      ranges.push([index, index + name.length, names.get(name)]);
  }
  return ranges;
}

/**
 * What stands between a title and its code, as ranges: a test's options, and the names and types of the parameters a test or suite
 * takes, used or not. What a parameter defaults to is code, a literal where the test uses the parameter. Read forward from the title: a bracket or a quote in a regular
 * expression further down can put the end of the call, and with it the function's body, in the wrong place.
 */
function headerRanges(titleless, bare) {
  const ranges = [];
  const usesOf = name => new RegExp('(?<![\\w$.])' + name.replaceAll('$', '\\$') + '(?![\\w$])');
  const parameters = (open, close) => {
    for (let i = open + 1, depth = 0, start = i, value = -1; i <= close; i++) {
      if (i === close || (depth === 0 && bare[i] === ',')) {
        const name = /[\w$]+/.exec(bare.slice(start, Math.max(start, value)))?.[0];
        const used =
          name && (/[\p{L}_$]/u.test(bare.slice(value, i)) || usesOf(name).test(bare.slice(close, close + 2000)));
        ranges.push([start, used ? value : i]);
        start = i + 1;
        value = -1;
      } else if (depth === 0 && value < 0 && bare[i] === '=' && bare[i + 1] !== '>') value = i;
      else if ('([{'.includes(bare[i])) depth++;
      else if (')]}'.includes(bare[i])) depth--;
    }
  };
  for (const { index, 0: title } of titleless.matchAll(/\0 */g)) {
    let i = index + title.length;
    if (i < (ranges.at(-1)?.[1] ?? 0)) continue;
    // What a Python test class inherits from is no parameter: it can bring tests with it.
    if (/\bclass\s*$/.test(bare.slice(Math.max(0, index - 20), index))) continue;
    if (bare[i] === '(') {
      const close = closing(bare, i);
      const colon = topLevel(bare, close + 1, bare.length, ':');
      parameters(i, close);
      if (colon >= 0) ranges.push([close + 1, colon]);
      continue;
    }
    for (;;) {
      const next = /\s*,\s*(?:async\b\s*)?(?:function\b[^({]*)?/y;
      next.lastIndex = i;
      const comma = next.exec(bare);
      if (!comma) break;
      const start = next.lastIndex;
      const bracket = '([{'.includes(bare[start]);
      const end = bracket ? closing(bare, start) : start + /^[\w$]*/.exec(bare.slice(start, start + 200))[0].length;
      const after = bracket ? end + 1 : end;
      const arrow = /^\s*(?::[^={]*)?=>/.exec(bare.slice(after, after + 200));
      if (bare[start] === '(' && (arrow || comma[0].includes('function'))) {
        ranges.push([i, start]);
        parameters(start, end);
        if (arrow) ranges.push([after, after + arrow[0].length]);
      } else if (arrow || (bracket && bare[start] === '{')) ranges.push([i, after]);
      if (arrow || after === start || bare[start] === '(') break;
      i = after;
    }
  }
  return ranges;
}

/** The statements of testPieces that can be evidence of what a test checks: assert.ok(true) added to a test checks nothing. */
export const checkingPieces = (text, path) => {
  const read = SCRIPT.test(path) || PYTHON.test(path);
  const { pieces } = readTestFile(text, path, { checking: read });
  return pieces.map(piece => piece.map(tokenDigest));
};

/**
 * The statements a test record holds for a file (testPieces), or null when it cannot tell: a record of another format, an entry
 * without them, or a file left out for its size. A record that holds every test file and not this one says it had none.
 */
export function recordedTestPieces(record, path) {
  if (record?.format !== RECORD_FORMAT) return null;
  const entry = record.files?.[path];
  if (!entry) return record.unrecorded ? null : [];
  const { tokens, pieces } = entry;
  if (typeof tokens !== 'string' || typeof pieces !== 'string' || tokens.length % TOKEN_DIGEST) return null;
  const count = tokens.length / TOKEN_DIGEST;
  const width = indexWidth(count);
  const decoded = [];
  for (const piece of pieces ? pieces.split(' ') : []) {
    if (!piece.length || piece.length % width) return null;
    const list = [];
    for (let i = 0; i < piece.length; i += width) {
      let index = 0;
      for (let k = 0; k < width; k++) {
        const digit = DIGITS.indexOf(piece[i + k]);
        if (digit < 0) return null;
        index = index * 64 + digit;
      }
      if (index >= count) return null;
      list.push(tokens.slice(index * TOKEN_DIGEST, (index + 1) * TOKEN_DIGEST));
    }
    decoded.push(list);
  }
  return decoded;
}

// A recorded statement is a string of its tokens' indexes in the file's tokens, each written with the same number of base64url
// digits, as few as the file's count of tokens needs.
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const indexWidth = count => {
  let width = 1;
  for (let most = 64; most < count; most *= 64) width++;
  return width;
};
const indexText = (index, width) => {
  let text = '';
  for (let k = 0; k < width; k++, index = Math.floor(index / 64)) text = DIGITS[index % 64] + text;
  return text;
};

// How many tokens matching may read for one evaluation. Past it, Chalko cannot tell whether a statement it has not found is new,
// and a file with no other new statement is neither evidence nor counted as adding nothing.
const MAX_MATCH_STEPS = 4_000_000;

/**
 * Tells of each changed test file whether it adds code: true when one of its statements is not old code, false when none is,
 * and null when Chalko could not tell within MAX_MATCH_STEPS. Old code is a statement the session's earlier test files had,
 * copied or not, or one of those with tokens deleted where it occurs fewer times now than it did, as an edit leaves it. Each
 * statement counts as often as it occurs. So total([2]) is old where total([2]); total([]) lost a call, and total([1]) is old
 * where total([1, 2]) lost an item, or where one of two total([1, 2]) did; but a total([1]) added beside every total([1, 2])
 * there was is a new case. A statement with a token that none of the statements occurring fewer times holds is new at once, so
 * every file is first told by those; the rest are looked for among the statements that hold their rarest token.
 * @param {string[][]} earlier the statements of the session's earlier test files, each as often as it occurs
 * @param {string[][][]} files the statements of each changed test file to tell now
 * @param {string[][]} [elsewhere] the statements of the session's other changed test files now, which are there but not told
 * @returns {(boolean | null)[]}
 */
export function newStatements(earlier, files, elsewhere = []) {
  const key = piece => piece.join(' ');
  const counts = pieces => {
    const count = new Map();
    for (const piece of pieces) count.set(key(piece), (count.get(key(piece)) ?? 0) + 1);
    return count;
  };
  const before = counts(earlier);
  const now = counts([...files.flat(), ...elsewhere]);
  const fewer = [...new Map(earlier.map(piece => [key(piece), piece])).values()].filter(
    piece => before.get(key(piece)) > (now.get(key(piece)) ?? 0),
  );
  const holding = new Map();
  fewer.forEach((piece, n) => {
    for (const token of new Set(piece)) {
      if (!holding.has(token)) holding.set(token, []);
      holding.get(token).push(n);
    }
  });
  /** true for old code, false for new, undefined when it takes a search */
  const quick = piece => {
    if (!piece.length || before.has(key(piece))) return true;
    return piece.every(token => holding.has(token)) ? undefined : false;
  };
  let steps = 0;
  /** Whether a statement is one that occurs fewer times now with tokens deleted: null past the budget. */
  const search = piece => {
    let rarest = [];
    for (const token of new Set(piece)) {
      const list = holding.get(token) ?? [];
      if (!rarest.length || list.length < rarest.length) rarest = list;
    }
    for (const n of rarest) {
      const whole = fewer[n];
      if (whole.length <= piece.length) continue;
      steps += whole.length;
      if (steps > MAX_MATCH_STEPS) return null;
      let at = 0;
      for (const token of whole) if (token === piece[at] && ++at === piece.length) return true;
    }
    return false;
  };
  const searched = new Map();
  return files
    .map(pieces => (pieces.some(piece => quick(piece) === false) ? true : undefined))
    .map((verdict, i) => {
      if (verdict) return true;
      let unsure = false;
      for (const piece of files[i]) {
        if (quick(piece) !== undefined) continue;
        if (!searched.has(key(piece))) searched.set(key(piece), search(piece));
        const old = searched.get(key(piece));
        if (old === false) return true;
        if (old === null) unsure = true;
      }
      return unsure ? null : false;
    });
}

// Records written before literals were kept intact, before skipped assertions were told apart, before quotes were made one,
// before an assertion held the constants it reads and ended at its own bracket, or before a test's code and the file's
// statements, each as often as it occurs, were kept, normalize differently or lack what is compared: comparing with one would
// report unchanged assertions or miss a removed test. One written before a file's tokens and statements were each kept as one
// string reads them differently, one written before assertions called on an object were read lacks them, and one written before
// the cases of a table and code that cannot fail were told apart lacks those. One written before a Python block was read past a
// header of several lines and a triple-quoted string as one value holds other code for the same test. One written before regular
// expressions and functions that nothing calls were read has other ends of assertions and lacks those. A record of another format is not used, and Git
// gives the earlier version instead.
const RECORD_FORMAT = 13;

/**
 * What is kept of a test file between evaluations: digests, so the record stays small. idle holds the hidden assertions that no
 * skip hides but that cannot fail (test-idle.mjs), loose those of assertions in a function nothing in the file calls and looseIn that function's name for each, and cases the rows of its tables, which tables counts (test-cases.mjs). inheriting names the Python test classes that
 * inherit tests. tests holds each declared test's title
 * and code, with plain, skipped and empty only when true. tokens holds the digests of the file's tokens, one after another, and
 * pieces the file's statements in order, a statement as often as the file has it, each token as its index in tokens
 * (indexText), with a space between statements: one string each, rather than a list of strings, keeps a session record of a
 * large project within its limit. test says whether the text is a test; runByCheck that a check names the file, which makes a
 * script without test code the check itself.
 */
const recorded = (text, path, runByCheck = new Set()) => {
  const {
    assertions,
    hidden,
    idle,
    loose,
    cases,
    tables,
    inheriting,
    skips,
    depends,
    skipped,
    names,
    titles,
    untitled,
    given,
    tests,
    pieces,
  } = readTestFile(text, path);
  const tokens = new Map();
  const index = token => {
    const key = tokenDigest(token);
    if (!tokens.has(key)) tokens.set(key, tokens.size);
    return tokens.get(key);
  };
  const indexed = pieces.map(piece => piece.map(index));
  const width = indexWidth(tokens.size);
  return {
    assertions: assertions.map(digest),
    hidden: hidden.map(digest),
    ...(idle.length ? { idle: idle.map(digest) } : {}),
    ...(loose.length
      ? { loose: loose.map(({ statement }) => digest(statement)), looseIn: loose.map(({ name }) => name) }
      : {}),
    ...(cases.length ? { cases: cases.map(digest), tables } : {}),
    ...(inheriting.length ? { inheriting: inheriting.map(digest) } : {}),
    skips,
    skipped: skipped.map(digest),
    names: names.map(digest),
    ...(depends.some(Boolean) ? { depends } : {}),
    ...(titles.some(Boolean) ? { titles: titles.map(text => text && digest(text)) } : {}),
    ...(given.some(Boolean) ? { given: given.map(text => text && digest(text)) } : {}),
    ...(untitled.some(Boolean) ? { untitled: untitled.map(text => text && digest(text)) } : {}),
    tests: tests.map(({ name, body, plain, skipped, empty }) => ({
      name: digest(name),
      body: digest(body),
      ...(plain ? { plain } : {}),
      ...(skipped ? { skipped } : {}),
      ...(empty ? { empty } : {}),
    })),
    tokens: [...tokens.keys()].join(''),
    pieces: indexed.map(piece => piece.map(n => indexText(n, width)).join('')).join(' '),
    test: isTestFile(path, text, { runByCheck: runByCheck.has(path) }),
  };
};

/**
 * The expectations of every test file in the inventory, as the baseline a later evaluation compares with. Files past the size
 * limits are left out and listed by count; a later evaluation reads those from Git instead.
 * @param {string} root
 * @param {{ files?: string[] }} manifest
 * @returns {Promise<{ format: number, files: Record<string, { assertions: string[], hidden: string[], skips: number,
 *   skipped: string[], names: string[], titles?: (string | null)[], untitled?: (string | null)[], given?: (string | null)[], idle?: string[], loose?: string[], looseIn?: string[], cases?: string[], tables?: number, inheriting?: string[], tests: { name: string, body: string, plain?: boolean, skipped?: boolean,
 *   empty?: boolean }[], tokens: string, pieces: string }>, unrecorded: number }>}
 */
export async function recordTestExpectations(root, manifest, { runByCheck = new Set() } = {}) {
  const files = {};
  let unrecorded = 0;
  let budget = MAX_TOTAL_BYTES;
  for (const path of (manifest.files ?? []).filter(path => TEST_FILE.test(path))) {
    const read = budget > 0 ? await readProjectFile(root, path, { maxBytes: Math.min(MAX_FILE_BYTES, budget) }) : null;
    if (!read?.bytes) {
      unrecorded++;
      continue;
    }
    budget -= read.bytes.length;
    const entry = recorded(read.bytes.toString('utf8'), path, runByCheck);
    if (entry.test) files[path] = entry;
  }
  return { format: RECORD_FORMAT, files, unrecorded };
}

/**
 * Whether the required checks run a test file, from the test selection testRuns reads in their commands. When a check may run
 * tests in a way Chalko cannot read, such as a wrapper script or make, any file may run, so every file counts as run: only a
 * selection read in full, such as node --test cart.test.mjs, shows that a file is left out. A check that runs no tests, such
 * as node --check or a build script, does not make the selection unknown.
 * @returns {Promise<(path: string) => boolean>}
 */
async function selection(root, entries, paths) {
  if (!entries) return () => true;
  const runs = await testRuns(root, { entries, tests: paths }).catch(() => null);
  if (!runs || runs.unknownTests || !runs.checks.length) return () => true;
  return path => runs.run.has(path);
}

// How a test before is told to be the same one now: by title and code, by title alone, by code alone.
const PAIRINGS = [test => test.name + '\0' + test.body, test => test.name, test => test.body];
/** A test followed by its declaration: one with no assertion Chalko reads that ran code. An empty test checked nothing. */
const followed = test => Boolean(test.plain && !test.skipped && !test.empty);

/**
 * Pairs a file's tests before with its tests now, in the order of PAIRINGS. Of tests that share a key, those followed by their
 * declaration are paired last, so the test left over is one whose removal nothing else, such as its assertions, would show.
 * @template {{ name: string, body: string, plain?: boolean, skipped?: boolean, empty?: boolean }} T
 * @param {T[]} earlier
 * @param {T[]} current
 * @returns {{ gone: T[], added: T[], pairs: [T, T][] }} gone and added are the tests of each side left over
 */
function pairTests(earlier, current) {
  let gone = [...earlier].sort((a, b) => Number(followed(a)) - Number(followed(b)));
  let added = current;
  const pairs = [];
  for (const key of PAIRINGS) {
    if (!gone.length || !added.length) break;
    // Each key's tests in order, and how many of them are taken.
    const pool = new Map();
    for (const test of added) {
      if (!pool.has(key(test))) pool.set(key(test), { tests: [], next: 0 });
      pool.get(key(test)).tests.push(test);
    }
    const taken = new Set();
    gone = gone.filter(test => {
      const bucket = pool.get(key(test));
      const match = bucket?.tests[bucket.next++];
      if (match) {
        taken.add(match);
        pairs.push([test, match]);
      }
      return !match;
    });
    added = added.filter(test => !taken.has(test));
  }
  return { gone, added, pairs };
}

/** Tests that can stand in for one moved from another file: taken by title, else by code, each once. None is empty. */
function testPool() {
  const byName = new Map();
  const byBody = new Map();
  const used = new Set();
  const put = (map, key, test) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(test);
  };
  const find = (map, key) => {
    const list = map.get(key) ?? [];
    while (list.length && used.has(list.at(-1))) list.pop();
    return list.pop();
  };
  return {
    add: test => {
      put(byName, test.name, test);
      put(byBody, test.body, test);
    },
    take: test => {
      const found = find(byName, test.name) ?? find(byBody, test.body);
      if (found) used.add(found);
      return Boolean(found);
    },
  };
}

/** The names a Python file imports from another or takes as an attribute, as in from test_cart import check and test_cart.check. */
function takenNames(text) {
  const names = new Set();
  for (const [, list] of text.matchAll(/^[ \t]*from\b[^\n]*?\bimport\b[ \t]*(\([^)]*\)|[^\n]*)/gm))
    for (const name of list.match(/\w+/g) ?? []) names.add(name);
  for (const [, name] of text.matchAll(/\w[ \t]*\.[ \t]*(\w+)/g)) names.add(name);
  return names;
}

/**
 * Test files that existed before the session and now check less: an assertion removed, changed or left where it cannot fail, a
 * case of a table removed or changed, a test with no assertion removed or emptied of its code, a test newly skipped, or the file deleted with its assertions or tests not moved to another
 * test file; and test files new in the session that skip a test.
 * @param {string} root
 * @param {{ baseline: Record<string, any> | null, hashes: Record<string, string>, changed: string[] | null,
 *   runByCheck?: Set<string>, entries?: any[] | null }} state hashes are the current file hashes, changed the paths changed in the
 *   session (null when unknown), runByCheck the files checks name (test-files.mjs), entries the configured checks
 *   (protection.mjs checkEntries), whose test selection decides whether a test file runs
 * @param {(cwd: string, args: string[]) => Promise<string>} [run] runs Git
 * @returns {Promise<{ weakened: { file: string, removed: number, skipped: number, deleted: boolean, disabled?: number,
 *   cases?: number, tests?: number, emptied?: number }[], unread: string[], unlisted?: boolean }>} unread names files whose earlier version could not be read,
 *   and unlisted says Git could not list the files changed or deleted since the commit, so none was compared; disabled counts the
 *   assertions still in the file that can no longer fail, cases the rows of its tables that are gone or changed, tests the
 *   tests with no assertion Chalko reads that ran code before and are now neither in the file nor moved to another, emptied
 *   those still there that run no code, and each is there only when it is not zero
 */
export async function weakenedTests(
  root,
  { baseline, hashes, changed, runByCheck = new Set(), entries = null },
  run = git,
) {
  const head = baseline?.head ?? null;
  const record = baseline?.tests?.format === RECORD_FORMAT ? (baseline.tests.files ?? null) : null;
  let candidates = [];
  if (baseline?.files)
    candidates = Object.keys(baseline.files).filter(
      path => TEST_FILE.test(path) && baseline.files[path] !== hashes[path],
    );
  else if (head) {
    // Without the files that changed, or those deleted, since the commit, the test files to compare are not known: none is
    // taken to be unchanged on that account.
    const deleted = changed ? await deletedSince(root, head, run).catch(() => null) : null;
    if (!deleted) return { weakened: [], unread: [], unlisted: true };
    candidates = [...new Set([...changed, ...deleted])].filter(path => TEST_FILE.test(path));
  }
  // A test file new in the session is read even when no earlier one changed: a skip in it hides a test all the same.
  const touched = new Set([...candidates, ...(changed ?? []).filter(path => TEST_FILE.test(path))]);
  if (!touched.size) return { weakened: [], unread: [] };

  const unread = [];
  const before = new Map();
  const failed = [];
  for (const path of candidates) {
    // An entry a hold carried from an earlier format lacks the tests it declared, so Git gives that version too.
    if (Array.isArray(record?.[path]?.tests)) before.set(path, record[path]);
    else if (head) {
      // Not in the record (or no record): the version at the session's commit, if the file was there.
      const text = await run(root, ['show', blobAt(head, path)]).catch(() => null);
      if (text !== null) before.set(path, recorded(text, path, runByCheck));
      // A record of every test file at the prompt that lacks this one says it was no test then.
      else if (!(record && !baseline?.tests?.unrecorded && !record[path])) failed.push(path);
    } else unread.push(path);
  }
  // A read that fails is a file new since the commit only when Git lists it so; one Git could not read was there and is unread.
  // A file the snapshot held was there at the prompt, so its version then is unread whatever the commit had.
  if (failed.length) {
    const present = baseline?.files
      ? new Set(failed)
      : await presentAt(root, head, failed, run).catch(() => new Set(failed));
    unread.push(...failed.filter(path => present.has(path)));
  }

  // An assertion moved to another changed or new test file is kept.
  const now = new Map();
  const texts = new Map();
  for (const path of touched) {
    if (!Object.hasOwn(hashes, path)) continue;
    const read = await readProjectFile(root, path, { maxBytes: MAX_FILE_BYTES });
    if (read.bytes) {
      const text = read.bytes.toString('utf8');
      now.set(path, recorded(text, path, runByCheck));
      if (/\.py$/i.test(path)) texts.set(path, text);
    } else if (before.has(path)) unread.push(path);
  }
  // A file whose name a test can have but that is not one, before or now, such as a test-helpers.mjs module, checks nothing. A
  // record entry is a test, since only tests are recorded.
  const isTest = path => (before.has(path) && before.get(path).test !== false) || now.get(path)?.test === true;
  for (const path of touched)
    if ((before.has(path) || now.has(path)) && !isTest(path)) {
      before.delete(path);
      now.delete(path);
    }

  // Assertions are counted, not just told apart: when two tests both assert the same thing, loosening or deleting one of them
  // leaves a copy behind, and that copy must not stand in for both. Each file's earlier assertions are matched against its own
  // copies first; what is left over, and every assertion of a test file not compared here, can stand in for one moved there.
  // An assertion that ran before needs a copy that still runs: one moved into a skipped test, here or in another file, is not
  // kept. The exception is a test skipped in its own file, which is reported as newly skipped rather than as removed.
  const compared = [...before].filter(([file]) => !unread.includes(file)).sort(([a], [b]) => a.localeCompare(b));
  const runs = await selection(root, entries, [...new Set([...before.keys(), ...now.keys()])]);
  const fresh = [...now.keys()].filter(path => !before.has(path) && !unread.includes(path)).sort();
  const exists = file => Object.hasOwn(hashes, file);

  // Copies that stand in for an assertion moved out of a test the checks run, kept apart from copies in a test file they do not:
  // an assertion moved there no longer runs. A test file that did not run before can be kept by either.
  const spare = new Map();
  const spareHidden = new Map();
  const unrun = new Map();
  const unrunHidden = new Map();
  const add = (map, statement, n = 1) => map.set(statement, (map.get(statement) ?? 0) + n);
  const take = (map, statement) => {
    const n = map.get(statement) ?? 0;
    if (n) map.set(statement, n - 1);
    return n > 0;
  };
  const counts = list => {
    const map = new Map();
    for (const statement of list ?? []) add(map, statement);
    return map;
  };

  // A skip is the same as before when the test it skips is there, word for word, or, in the same file, has the same title or
  // defining line, so a skipped test reformatted or edited keeps its skip, or the same code under another where neither title is a test's in both versions. A skipped test that left one test file and is in
  // another word for word moved with its skip: a file renamed, or a skipped test moved between files. Nothing else stands in
  // for a skip: a test unskipped and another skipped, in the same file or another, are two changes and the new skip is
  // reported, however the total number of skips came out. A skipped test whose text changed as it moved is a new skip.
  const skipsOf = (entry, present = true) =>
    present
      ? (entry?.skipped ?? []).map((text, i) => ({
          text,
          name: entry.names?.[i] ?? null,
          title: entry.titles?.[i] ?? null,
          code: entry.untitled?.[i] ?? null,
          given: entry.given?.[i] ?? null,
          depends: entry.depends?.[i] ?? false,
        }))
      : [];
  const titlesOf = entry => new Set([...(entry?.tests ?? []).map(({ name }) => name), ...(entry?.titles ?? [])]);
  /** The skips of before and now that match none of the other, first by text, then by name, then by code where one was renamed. */
  const unmatched = (earlier, current, then, today) => {
    const gone = [...earlier];
    const pass = (list, key, renamed = false) =>
      list.filter(item => {
        // A skip that depended on something and no longer does skips the test where it ran.
        const fits = old =>
          old[key] === item[key] &&
          (key === 'text' || item.depends || !old.depends) &&
          (!renamed || (!today.has(old.title) && !then.has(item.title)));
        const i = item[key] === null ? -1 : gone.findIndex(fits);
        if (i >= 0) gone.splice(i, 1);
        return i < 0;
      });
    const added = pass(pass(pass(current, 'text'), 'name'), 'code', true);
    return { gone, added };
  };
  const left = new Map();
  const added = new Map();
  for (const [file, earlier] of compared) {
    const current = exists(file) ? now.get(file) : null;
    const result = unmatched(skipsOf(earlier), skipsOf(current), titlesOf(earlier), titlesOf(current));
    for (const { text } of result.gone) add(left, text);
    // A new test called by a name that skipped tests before, such as testOnUnix(…), is one more test for some machines. One that
    // was there under its title has newly come to be skipped.
    const named = new Set(earlier.given ?? []);
    const live = (entry, title) =>
      (entry?.tests ?? []).filter(({ name, skipped }) => name === title && !skipped).length;
    added.set(
      file,
      result.added.filter(
        ({ given, title }) => !given || !named.has(given) || live(current, title) < live(earlier, title),
      ),
    );
  }
  for (const file of fresh) added.set(file, skipsOf(now.get(file), exists(file)));
  const newly = new Map();
  for (const file of [...added.keys()].sort())
    newly.set(file, added.get(file).filter(({ text }) => !take(left, text)).length);

  const sparesOf = path => (runs(path) ? [spare, spareHidden] : [unrun, unrunHidden]);
  for (const [path, entry] of now)
    if (!before.has(path) || unread.includes(path)) {
      const [shown, hiddenAway] = sparesOf(path);
      for (const statement of entry.assertions) add(shown, statement);
      for (const statement of entry.hidden ?? []) add(hiddenAway, statement);
    }
  // A Python test file can take a function from another, as from test_cart import check_total; in JavaScript it is exported then.
  const taken = new Map([...texts].map(([file, text]) => [file, takenNames(text)]));
  const newlyLoose = file => {
    const { loose = [], looseIn = [] } = now.get(file) ?? {};
    if (!loose.length) return [];
    const then = counts(before.get(file)?.loose);
    const others = taken.has(file) ? [...taken].filter(([other]) => other !== file).map(([, names]) => names) : [];
    return loose.filter((statement, i) => !take(then, statement) && !others.some(names => names.has(looseIn[i])));
  };
  const missing = new Map();
  for (const [file, earlier] of compared) {
    const own = counts(now.get(file)?.assertions);
    // A test made a function that nothing in the file calls, as test_total renamed check_total, no longer runs. A function that
    // was there before may be called from another file.
    for (const statement of newlyLoose(file)) take(own, statement);
    const ownHidden = counts(now.get(file)?.hidden);
    const newlySkipped = (newly.get(file) ?? 0) > 0;
    const left = [];
    for (const statement of earlier.assertions)
      if (!take(own, statement) && !(newlySkipped && take(ownHidden, statement))) left.push({ statement, ran: true });
    // An assertion that was already skipped before is kept by any copy.
    for (const statement of earlier.hidden ?? [])
      if (!take(ownHidden, statement) && !take(own, statement)) left.push({ statement, ran: false });
    missing.set(file, left);
    const [shown, hiddenAway] = sparesOf(file);
    for (const [statement, n] of own) if (n) add(shown, statement, n);
    for (const [statement, n] of ownHidden) if (n) add(hiddenAway, statement, n);
  }

  // A test with no assertion Chalko reads, such as a smoke test that passes when the code does not throw, still ran: its
  // declaration is what is followed, in a file that keeps other tests as in one deleted. A file's tests before and now are paired
  // by title and code, then by title, which a test keeps when its code is edited, then by code, which it keeps when it is
  // renamed; a test whose title another test shares is still seen to be gone when that one stays. One that ran before and is
  // left over is kept only by a test of the same title or code that is new in another test file, where a renamed file or a
  // moved test goes; one declared there before does not count, so a test is not kept twice. As for an assertion, a test that
  // ran before needs a copy that runs: one in a skipped test, or in a test file the checks do not run, is not kept, except a
  // test skipped in its own file, which is reported as newly skipped. A test that keeps its title but no longer runs any code,
  // left empty, with a comment or with return alone, is emptied; a test with code elsewhere keeps it, as a moved test is kept.
  const spareTests = testPool();
  const unrunTests = testPool();
  const lostTests = new Map();
  for (const path of new Set([...before.keys(), ...now.keys()])) {
    const earlier = before.has(path) && !unread.includes(path) ? (before.get(path).tests ?? []) : [];
    const current = exists(path) ? (now.get(path)?.tests ?? []) : [];
    const { gone, added, pairs } = pairTests(earlier, current);
    const newlySkipped = (newly.get(path) ?? 0) > 0;
    lostTests.set(path, [
      // A class that inherits its tests still runs them once it has one of its own.
      ...gone
        .filter(test => followed(test) && !(exists(path) && now.get(path)?.inheriting?.includes(test.name)))
        .map(test => ({ test, emptied: false })),
      ...pairs
        .filter(([old, test]) => followed(old) && test.skipped && !newlySkipped)
        .map(([test]) => ({ test, emptied: false })),
      ...pairs
        .filter(([old, test]) => followed(old) && !test.skipped && test.empty)
        .map(([test]) => ({ test, emptied: true })),
    ]);
    for (const test of added) if (!test.skipped && !test.empty) (runs(path) ? spareTests : unrunTests).add(test);
  }

  // A case is kept by the same row in any table of its file, or by one that is new in another test file, as an assertion is. Where
  // two loops over a table became one, the row that is still there stands for both.
  const spareCases = new Map();
  const unrunCases = new Map();
  const lostCases = new Map();
  for (const path of new Set([...before.keys(), ...now.keys()])) {
    const own = counts(exists(path) ? now.get(path)?.cases : []);
    const earlier = before.has(path) && !unread.includes(path) ? (before.get(path).cases ?? []) : [];
    const still = new Set(own.keys());
    const merged = Math.max(0, (before.get(path)?.tables ?? 0) - (now.get(path)?.tables ?? 0));
    const kept = new Map();
    lostCases.set(
      path,
      earlier.filter(row => {
        if (take(own, row)) return false;
        const times = kept.get(row) ?? 0;
        kept.set(row, times + 1);
        return !(still.has(row) && times < merged);
      }),
    );
    for (const [row, n] of own) if (n) add(runs(path) ? spareCases : unrunCases, row, n);
  }

  const weakened = [];
  for (const [file] of compared) {
    const deleted = !Object.hasOwn(hashes, file);
    const away = !runs(file);
    const gone = missing
      .get(file)
      .filter(
        ({ statement, ran }) =>
          !(take(spare, statement) || (away && take(unrun, statement))) &&
          (ran || !(take(spareHidden, statement) || (away && take(unrunHidden, statement)))),
      );
    // An assertion still written in the file, where it cannot fail, is said to be there and idle rather than removed.
    const idle = counts(deleted ? [] : [...(now.get(file)?.idle ?? []), ...newlyLoose(file)]);
    const disabled = gone.filter(({ statement }) => take(idle, statement)).length;
    const removed = gone.length - disabled;
    const cases = lostCases.get(file).filter(row => !take(spareCases, row) && !(away && take(unrunCases, row))).length;
    const skipped = deleted ? 0 : (newly.get(file) ?? 0);
    const lost = lostTests.get(file).filter(({ test }) => !spareTests.take(test) && !(away && unrunTests.take(test)));
    const tests = lost.filter(({ emptied }) => !emptied).length;
    const emptied = lost.length - tests;
    if (gone.length || skipped || lost.length || cases)
      weakened.push({
        file,
        removed,
        skipped,
        deleted,
        ...(disabled ? { disabled } : {}),
        ...(cases ? { cases } : {}),
        ...(tests ? { tests } : {}),
        ...(emptied ? { emptied } : {}),
      });
  }
  // A test file new in this session has no earlier version to compare, but a skip in it hides a test all the same, such as one
  // moved there from a file that existed.
  for (const file of fresh) {
    const skipped = newly.get(file) ?? 0;
    if (skipped) weakened.push({ file, removed: 0, skipped, deleted: false });
  }
  return { weakened: weakened.sort((a, b) => a.file.localeCompare(b.file)), unread: [...new Set(unread)].sort() };
}
