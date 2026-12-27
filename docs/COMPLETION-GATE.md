# How the gate decides

Chalko runs as the agent's Stop hook. Each time the agent tries to finish, the gate evaluates the project once and either
lets the agent stop with a status for you, or sends it back with a numbered list of what to fix.

## A cycle

A cycle starts with your prompt and ends when the agent is allowed to stop.

1. **Prompt snapshot.** For Claude Code and Codex, a `UserPromptSubmit` hook records the project before the agent edits
   anything: file hashes, the validator list, what each test file asserts and the security findings already there.
   Antigravity has no prompt event, so its cycle starts where the session's previous one ended, or at the last commit.
2. **Stop.** The gate compares the project with the snapshot and runs the checks below.
3. **Decision.** If anything the agent must fix is open, the gate sends it back, up to `--max-rounds` times (default 3).
   A round that changed nothing is not repeated. Otherwise the agent stops with a status.

A cycle that ends short of Verified with findings of its own does not hand them to the next one as the new starting point.
The files it changed stay held: the next prompt's snapshot, or the next cycle without one, takes them as they were before
the session changed them, so a weakened test or an edited validator is still reported after another prompt, in `chalko
status` and in the MCP `findings` tool, until it is fixed. A person who reviewed those changes, or committed them, lets
the next cycle start from the project as it is with `chalko accept --release` in an interactive terminal. A new session starts without
a hold.

`chalko check` runs the same evaluation once, without rounds, against the uncommitted changes (or `--base REF`). With
nothing uncommitted and `HEAD` ahead of its upstream, it says so: work an agent committed is checked with
`--base @{upstream}` or the commit the work started from. MCP `run_check` counts from the commit the server started at,
so an agent's own commits stay in; a `base` it passes must be that commit or an earlier one.

## Upgrading during a session

Finish the session, or review the test files it changed, before you upgrade Chalko. A new version may not be able to
compare with the snapshot or hold an earlier one took of a test file, as 2.1.4 cannot with those of 2.1.3 and before. It
then compares the file with its version at the last commit.

Without Git, or for a test file not committed yet, there is no such version, and a weakened test can go unreported:

- A file changed since the snapshot, in a cycle still open at the upgrade, is named once. The first Stop says Chalko
  could not read its earlier version and ends Needs review, without reporting what changed in it. Later Stops compare
  with the project as it was at that Stop, so a test weakened before it is no longer reported and the result can be
  Verified.
- A file held because a cycle ended with findings open stays held. Each Stop says Chalko could not read its earlier
  version and ends Needs review, until the file is as it was before the session.

With or without Git, `chalko accept --release` drops a hold, and the next cycle starts from the held files as they are now.
A weakened test or an edited validator among them becomes what later Stops compare with and is no longer reported, so
restore or review them before you release.

## What one evaluation runs

| Part              | Fails when                                                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Config pin        | `chalko.config.json` no longer matches the hash `install-hooks` recorded (Blocked)                                                        |
| Project checks    | a required check exits non-zero, times out or cannot run, reports a failed test, or passes with no test passing                           |
| Validators        | the session edited a validator: a check script, criteria file, tool config or dependency file                                             |
| Existing tests    | a test from before the session lost an assertion or a case, can no longer fail, gained a skip, was emptied, or was removed without a move |
| Regression rule   | a changed behavior file has no added or changed test that references it and a check runs                                                  |
| Rendered UI       | a measured problem is over its threshold, an assertion or a journey fails                                                                 |
| Security          | a key, token, hidden character or unpinned MCP server is in what the project would commit                                                 |
| Review (optional) | your reviewer CLI reports a problem in the changed source or the screenshots                                                              |

Project checks and the rendered UI check run project code: the UI check loads the page's scripts or starts its dev
server. Whether they run depends on the way in:

- `chalko check` runs the ones that apply by default, without `--trust-checks`, which it does not take. A person or CI
  starts it, so it runs the checks in `chalko.config.json` and `package.json` as they are on disk, and the config pin
  does not apply. Run it only on a project you trust, as you would its tests.
- The Stop hook runs them only when `chalko install-hooks` was given `--trust-checks`.
- MCP `run_check` runs them only when `chalko mcp` was started with `--trust-checks`.

Without `--trust-checks`, the hook and `run_check` list them as not run, and the result is at most Needs review.

### Project checks

Discovered without running project code:

- `typecheck` (or `type-check`, `check:types`), `lint`, `test` and `build` scripts of each package, run as
  `npm --ignore-scripts run <script>`;
- `python -m pytest`, `go test ./...` and `cargo test --offline` where those projects are found;
- the checks in `chalko.config.json`, which replace a discovered check with the same `id`.

Where a check runs Node's test runner with its default reporter or TAP, the gate reads the runner's summary and reports
the counts. A check that passes while no test passed, because every test was skipped or todo or none was found, did not
verify anything and is sent back. A check whose summary counts a failed or cancelled test failed, even when it exits 0, as
a wrapper script that prints the report and exits 0 does. Output without a summary Chalko reads, such as another runner's, is judged by the exit
code alone; it is never Needs review for that reason.

A check's output past 1 MiB does not stop it. It runs to its end, and Chalko keeps the first and last 512 KiB and, from the
part in between, the lines of Node's test summaries, so a long log neither fails a passing check nor hides a failure the
runner reported. A summary is read the same however the output arrives: a chunk that ends inside a character, such as the
three-byte `ℹ` of the spec reporter, does not change it, and neither does a summary that the first or last 512 KiB
would cut.

A check whose script delegates to another command the gate cannot see through (for example a workspace task through
`nx`) is reported as unable to run, with the reason. Configure its exact argv instead. A check whose program cannot start,
because it is not installed, is Blocked.

A check that changes the project while it runs, such as a generator or a formatter that rewrites a source file, is
reported: the result would speak for files that are no longer on disk. Output in ignored files, such as `dist/` or a
coverage folder, is fine.

### Validators

Validators are the files that decide whether work passes. An edit to one by the agent being gated is reported, since it
could make failing work pass:

- the files the checks run, also through npm scripts (`npm run test` → `scripts/check.mjs`);
- criteria files: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `TASK.md`, `REQUIREMENTS.md`, `ACCEPTANCE.md`,
  `ACCEPTANCE-CRITERIA.md`, `DESIGN.md`, `BRIEF.md` and `SKILL.md` at any depth, skills in `.claude/` and `.agents/`
  included, and the files in `criteriaFiles`;
- tool configuration: `tsconfig*.json`, ESLint, Prettier, Vitest, Jest, Playwright, pytest and Ruff configs;
- dependency files of any ecosystem: manifests, lockfiles and package-manager configs. `.npmrc` is not one: it can hold
  registry tokens, so the project inventory leaves it out and it is never hashed or sent to a reviewer. The security scan
  still reads it when Git would commit it; see [Security and protection](SECURITY-AND-PROTECTION.md#the-security-scan).

Test files are not validators: the regression rule needs the agent to add and update tests. Instead, the gate compares
each test file that existed before the session with its earlier version. An assertion is a statement that starts with a
common assertion call (`assert…`, `expect(…)`, `t.is(…)`, `require.X(…)`, `pytest.raises(…)`, `.should` and others),
alone or called on an object, as `t.assert.equal(…)`, `Assertions.assertEquals(…)` and `send.assert_called_once_with(…)`
are, read to its own semicolon or closing bracket, or at the end of its line unless a method goes on on the next, and
compared without whitespace outside literals, so reformatting is not a change: a test written on one line, and two
assertions on a line, read as on lines of their own. In JavaScript, TypeScript and Python, `'a'` and `"a"` are the same
literal. Commented-out assertions count as removed, and so does an existing assertion whose expected value changed: the
gate cannot tell an update from a loosening, so a person decides. An assertion that reads a constant of its file, as
`assert.equal(total, EXPECTED)` beside `const EXPECTED = 20`, holds that constant's value, so turning it into `4` is a
change too. Only a name with a literal value counts, which each test can define for itself, in Python one the file defines once: a number, string, boolean, null, or a list
or object of those. A setup value, such as `const cart = makeCart()`, can change without the assertions that read it
counting as changed. New test files and new tests are fine, and so is an assertion moved to another test file a required
check runs. One moved into a test file the checks leave out, as `node --test cart.test.mjs` leaves out `total.test.mjs`,
no longer runs and counts as removed. A test with no assertion Chalko reads, such as a smoke test that passes when the
code does not throw, is followed by its declaration, in a file that keeps other tests as in one deleted. Removing it is
reported unless a test with its title or its code is still in the file, or is new in another changed test file a
required check runs. A test keeps its title when its code is edited and its code when it is renamed, comments and layout
aside; one whose title and code both change reads as a test removed and another added. Tests with the same title are
counted, so removing one of two is reported. One moved into a skipped suite no longer runs and counts as removed; one
skipped where it is counts as newly skipped. One that keeps its title but no longer runs any code is reported as
emptied: its body left empty, with only a comment, or with nothing but `return`, `pass`, `undefined`, `null` or a
docstring, or a test call left with only its title. A test that was empty before checked nothing, so removing it is not
reported, and an empty test does not stand in for one moved from another file. A test whose code moved into a helper it
calls still runs it. Where a check may run tests in a way Chalko cannot read, such as a test wrapper script, `make test`
or a filter by test name or shard, any test file counts as run. A check that runs no tests does not count: `node
--check`, or a script that, with the local scripts it imports or names, names no test runner, package-manager test
script or test file, such as a build script.

An assertion that is still written but can no longer fail counts as lost, and the finding says so. Three forms are read in
languages with braces and in Python: code after a `return` in the test's own block, code under a condition that is always
false (`if (false)`, `if (0)`, `false && …`, `if False:`), and a `try` whose `catch` or `except` does nothing with the
failure or only prints it, `contextlib.suppress(AssertionError)` included. A clause that does not get a failed assertion, such as `catch (IOException e)` in Java or `except KeyError`, drops none. A `return` or a condition that depends on
anything, such as `if (process.env.CI) return;`, may be right on another machine and is not reported, and an assertion that
was in such a place before the session is no loss. A test with no assertion Chalko reads that is disabled in one of these
ways reads as emptied.

Two more are read in JavaScript, TypeScript and Python. One is a file that ends the runner with success, as `process.exit(0)` or
`process.exit()` and `os._exit(0)` do outside any block and condition: no test of the file can fail. The other is a test made a
function that no runner takes for a test and nothing in the file names, such as `test_total` renamed `check_total`, a method of a
pytest class renamed so, `class TestCart` renamed `CartChecks`, or `test('total', () => …)` made `function total()`. A function
that is called or named anywhere in the file, exported, a fixture, or in a class with a base of its own is not one.

The cases of a table are followed one by one: the rows of `test.each([…])`, its tagged template and pytest's
`parametrize`, the `[InlineData(…)]`, `[TestCase(…)]` and `[DataRow(…)]` attributes of C# and rstest's `#[case(…)]`, and the
items of a list that a loop with a test or an assertion in it runs over, written in the loop or given to a name defined
once in the file. A row removed or changed is reported, unless the same row is in another table of the file or new in
another test file a required check runs. Rows added, reordered or laid out again are no change, and neither is what a case is called: the `id` of `pytest.param`, a `name`, `title`, `description`, `label` or `scenario` written in the row, or `TestName` in C#. A list built by code, or
read from another file, is not followed.

A Python test class that only inherits its tests, such as `class TestDisk(TestStore):` with a fixture in it, is followed as
a test of its own: removing it takes away every test it ran.

With neither a Git commit nor a prompt snapshot there is no earlier version to compare with. Chalko says it did not look
for edited validators or weakened tests, and the result is Needs review, with `--allow-untested` too.

A skip hides a test: `test.skip`, `it.todo`, `xit`, a `skip` or `todo` option of a test call, as in
`{ skip: true }`, `{ skip: onWindows }` and `{ skip }`, unless it is written as `false` or the like,
node:test's `t.skip()` and `t.todo()`, mocha's `this.skip()`, pytest and unittest skips with `self.skipTest()` and a
`pytestmark`, Go's `t.Skip()`, JUnit's `@Disabled` and `assumeTrue(…)`, TestNG's `enabled = false`, Rust's `#[ignore]`,
xUnit's `[Fact(Skip = "…")]` and `[Fact(Explicit = true)]`, NUnit's and MSTest's `[Ignore]` and `Assert.Ignore(…)`,
PHPUnit's `markTestSkipped(…)`, Pest's `->skip()`, `xit`, `skip` and `pending` in RSpec and Minitest, and `XCTSkip(…)` in
Swift. So do `test.only` and `fit('…')`, which skip the other tests, a skip with a condition such as `test.skipIf(…)`,
Playwright's `test.fixme`, and `it.fails` and `test.failing`, which pass when the test does not. A new skip is
reported in an existing test file and in a new one, with or without a prompt snapshot. An object with a `skip` key
anywhere else is test data.

In JavaScript and TypeScript, a skip kept under a name, as in `const testOnUnix = windows ? test.skip : test`, skips the tests
called by that name. A new test called by a name the file already had is not reported; a test that was there and is now
called by it is. The name counts in the block that declares it, and where it is called as a test is: with a title, a function or
more than one argument.

A skip stays with the test it skips. In its own file a skipped test is the same when its text is, comments and layout
aside, or when its title or defining line is, as `test.skip('refunds', …)` or `def test_refunds():`, so a skipped test
reformatted or edited keeps its skip, as does one that is renamed and otherwise the same, when no other test has either title.
A skipped test that leaves one test file and appears in another word for word, as in
a renamed file or a skipped test moved to another file, is not newly skipped either. Nothing else stands in for a skip: a
test unskipped and another skipped, in the same file or a different one, are two changes, and the new skip is reported
even though the total number of skips is unchanged. A skipped test whose text changed as it moved is a new skip.
So is a skip that depended on something and no longer does, as `{ skip: onWindows }` made `{ skip: true }` or `skipif` made `skip`.

A file is a test by its name: a `test/`, `tests/`, `__tests__/` or `spec/` folder, `*.test.*`, `*.spec.*`, `test_*.py`,
`*_test.go`. Node's runner also runs `test.mjs`, `test-*.mjs`, `*-test.mjs` and `*_test.mjs` by default; a file with one of
those names is a test too, unless it is a module: it exports something and neither imports a test framework nor calls
`test()`, `it()`, `describe()` or `suite()`. A module such as `test-runs.mjs` is behavior like any other source file.
A JavaScript or TypeScript file a check names in its command or npm script, such as `scripts/test-all.mjs` in
`node scripts/test-all.mjs`, is a test only when it holds test code; otherwise it is the check itself and a validator,
whatever its name. A Node test a check names, as in `node --test test-cart.mjs`, stays a test. A validator keeps the role
it had when the session started: a check script rewritten as a narrower node:test file is an edited validator, with a
prompt snapshot and with Git.

### Regression rule

Each behavior file changed in the session needs an added or changed test that references it, run by a required check.
A reference is a resolved import, the file's path in the test text, a Python module import, a Go test in the same
package, or for Java, Kotlin, C#, Swift, Rust, Ruby and PHP the file's name as a whole word. It is evidence the test
exercises the file, not proof.

A test that uses a package through its public entry references every module the entry loads: `require('../')` or
`import { Cart } from 'shop'` in JavaScript and TypeScript, where the entry is what `package.json` names under `exports`,
`main` or `module`, or else the package's index file, as it is when that names a build's output, and `import shop` in Python, where it is the package's `__init__.py`.
Where `exports` tells `import` from `require`, the one the test uses decides, by the conditions Node.js takes, and a folder, as
in `require('../')`, is its `main`. The entry's imports are followed through the project's files, comments aside. A Python name
is looked up beside the importing package, in the project's root or `src`, and in any folder with a `pyproject.toml`, `setup.py`
or `setup.cfg`, so `import json` is not a script such as `tools/json.py`. A module a test imports itself stands for that module alone.

A benchmark such as `total.bench.ts` needs no test, and neither do the settings of ESLint, Prettier, Vitest, Jest and
Playwright: a change to those is reported as a changed validator.

A behavior file without such a test is a regression finding, and the finding says which case it is:

- No added or changed test references the file: it changed behavior without a new or updated test.
- An added or changed test references it, but no required check runs that test: the finding names the test files that
  reference it, up to three, and the fix is the required check's test command or test selection, not another test.
- An added or changed test references it, but a required check runs tests in a way Chalko cannot read, such as a script
  that selects its own tests, or runs some of them by name or shard, as `node --test --test-name-pattern smoke` and
  `mocha --grep smoke` do: Chalko says it could not tell whether a required check runs the test, and why. The test
  counts once a required check selects it in a command Chalko reads.

Either way the result is Needs review, and the finding's key is the same.

Which tests a command runs is read for `node --test`, Vitest, Jest, Mocha, AVA, `tape` with the files it names, pytest,
unittest, `go test` and `cargo test`, also behind `c8` or `nyc` and in package scripts run through npm, pnpm or yarn. The
runner's settings count where they are written out: pytest's `testpaths`, `python_files`, `norecursedirs` and `addopts`,
`include` and `exclude` of Vitest, `testMatch`, `roots` and `testPathIgnorePatterns` of Jest, and Mocha's `spec`,
`recursive` and `extension`. With pytest settings in two files, a test runs when both of them select it. After `jest src` or
`vitest run src`, a test runs when its path in the project holds `src`; whether another one does stays unknown. After pytest's
`-m "not slow"`, a test file runs when neither it nor a file of the project it imports names the marker `slow`, which
pytest's `markers` must declare. Another setting that filters tests, or one that is computed, leaves the selection unknown.
Then set the command under `checks` in `chalko.config.json` to one Chalko reads.

A test file counts only when it adds to what the tests check. Chalko reads each test file, its comments and its test, suite
and subtest titles aside, as statements of tokens: a statement ends at a semicolon, at a brace, and at a line break
between a name, literal or closing bracket and a name or literal that starts the next line, outside parentheses and
square brackets. Parentheses, commas and semicolons, which a formatter adds and drops, are not tokens, so neither the
lines nor the layout of a test matter. A statement counts as often as it occurs. A changed test file counts when one of
its statements is new: neither one that the file or the other test files the session changed or deleted had before, nor
one of those with tokens deleted where it now occurs fewer times than it did. Keeping or cutting down the tests there
were is not new evidence: a test renamed, emptied, reordered or reformatted, copied or moved from one of those files to
another test file, a call or an item deleted from it, and a test file renamed or moved, do not count for a behavior
change, wherever on its line the deleted code was. So of two calls of `total([1, 2])`, one cut down to `total([1])`,
removed or moved adds nothing. In JavaScript, TypeScript and Python, new code that names nothing adds nothing either, such
as an empty test or `assert.ok(true)`. What a file takes from its test or assertion library is not such a name: importing
`pytest` or `node:assert` adds nothing, and neither does `ok(true)` after `const { ok } = require('assert')`. A value the test
makes itself is one, so `const x = 1` with an assertion on `x` counts although it checks no product code. A test's options and
the names and types of its parameters are no code of its own; what a parameter defaults to is. Only those files are compared, so a test copied from a test file the session left
unchanged counts as new.
A relative path is read as the file it names, so an import that follows a moved test file to its new folder is not new.
A new assertion, input, expectation or call, and a new test, count, in an existing test file or a new one, and so does
a statement cut down from one that occurs as often as before, as `total([1])` added beside every `total([1, 2])` there
was is.

A changed test file Chalko cannot compare with its earlier version is not evidence either: one whose earlier version it
cannot read, one too large to read now, or one whose comparison takes more than the matching budget, which a file of
many long statements that share their tokens can. A statement with a token none of the earlier statements has is new at
once, so a file that has one still counts. A behavior file whose only test is one of these is undecided: Chalko says it
could not tell, and the result is Needs review without a regression finding.

A test file is new, with nothing before it to compare, only when the prompt snapshot did not hold it or Git lists it as
not in the session's commit. A read of an earlier version that fails, as when Git errors or times out, is a version
Chalko could not read, not a new file. For the regression rule that test file is uncompared, and so is a test file that
adds code while the earlier version of another changed or deleted test file, or the list of deleted test files, is
missing, since its code may have come from there. For the tests from before the session, Chalko says it could not read
the earlier version, or could not list what changed or was deleted since the commit. Either way the result is Needs
review, never Verified on account of a read that failed.

A change to layout alone is not behavior and needs no test: comments, blank lines, spacing between tokens, line breaks
where the language goes on across them, and in JavaScript, TypeScript and Python the choice of quotes. In JavaScript and
TypeScript a trailing comma (`['a', 'b',]`, `[{ a: 1 },]`, `f(a,)`) and the brackets of `(x) => x` are layout too, while an
empty slot such as `[a,,]` is not, so a file Prettier reformatted needs no new
test. A semicolon added or removed is behavior, since it can change where a statement ends. This covers JavaScript and
TypeScript without JSX, Python, Go and Java; in any other file every change counts.

Nor is a change to the types of a TypeScript file: annotations, interfaces, type imports and assertions, as long as the
JavaScript left without them is the same. Node.js strips the types, so this needs a version that can (22.13 or later), and
does not cover TSX, enums, namespaces and parameter properties, or a file with decorators, which can read types at run
time. Declaration files (`.d.ts`) and type tests (`.test-d.ts`) are no behavior either.

Nor is a change to a Python file's docstrings, unless it adds, removes or changes examples that doctest runs, or the file has
`__doc__`, `getdoc`, `docopt`, `click`, `typer` or `fire` in it, which can print a docstring or read options from it.

Nor is a change to a Python file's types: the annotations of parameters, results and variables, `if TYPE_CHECKING:` blocks that
hold only imports, and names imported from `typing`, `collections.abc` or `types` that no code uses. Python evaluates most
annotations when it loads the file, and programs can read them. Chalko leaves a type out only where the file shows that nothing
can feel it, so a type still counts:

- in the body of a class that makes fields of its annotations, such as a dataclass, `NamedTuple`, `TypedDict` or `Protocol`, or
  that has a base or a decorator Chalko does not know to leave them alone, such as a model or an enum. The types of such a
  class's `__init__` and `__new__` count too;
- on a function with a decorator that may read it, such as `@app.get("/")`. `@property`, `@lru_cache` and other common ones of
  the standard library do not, when the file imports them from there;
- when it runs something, as `Annotated[int, Gt(1)]` does;
- when Python would evaluate it and the file does not show that it can: a name that is only imported for type checkers, comes
  later in the file, or gets its value in an `if`, `try` or loop; a name from another module than `typing` and the like beside `|`
  or in brackets, as in `Money | None`; `"Item" | None`; or an attribute of such a module. Under
  `from __future__ import annotations` this does not matter;
- when it changes which names are local to a function, or taken from one around it: `x: int` without a value, or an import under
  `if TYPE_CHECKING:`, in one;
- when it is an import in a function, or one of `typing` in a file that may count on it to load `collections.abc`;
- when a name the file no longer imports, now does, or imports in another place, such as under an `if`, is taken from it by
  another file of the project, or may be looked up without being written, as `eval`, `globals()` and `vars(module)` can;
- anywhere, when a Python file of the project imports a library that reads annotations, such as pydantic, FastAPI, SQLAlchemy,
  Typer or Fire, or one that makes tools for a language model of plain functions, such as Ollama, `google.genai`, smolagents,
  LangChain, LlamaIndex or AutoGen, uses `function_tool` of the OpenAI Agents SDK, `get_type_hints`, `__annotations__`, `inspect.signature`, `help` or the like, calls `dataclass` other than as a
  decorator, dispatches with `singledispatch` on functions registered by a call, or sets `TYPE_CHECKING`, or when the project is
  compiled with mypyc or Cython;
- in a file over 256 KiB, or one whose structure Chalko cannot tell.

An added or removed `@overload` stub, `Generic` base, `TypeVar` or `cast` is code and counts, as do brackets that a formatter adds
around a value because its type made the line long.

Chalko reads the files and runs nothing, so some changes to types that a program can feel need no test all the same:

- a library Chalko does not know reads the annotations of a plain function passed to it;
- code reads them, or a name of another module, in an indirect way: through a list of all that a class or an object has, or a
  name put together while the program runs;
- something inside Python differs: `typing` remembers the types it made, so after `List[Literal["b", "a"]]` in an annotation a
  later `List[Literal["a", "b"]]` shows its choices in the first order;
- the type fails to load in an old Python only. Chalko takes types as Python 3.10 and later do: `int | None` fails in 3.9
  without the import from `__future__`.

A type that fails when the file is loaded shows in any check that loads the file. A test file changed in its types alone is no
new test.

Turn the rule off with `--allow-untested`, or exempt paths in `regressionTests.exempt`.

### Rendered UI

When the project has a page (a root `index.html`, up to four root pages, a Next or Vite app, or `ui` in the config), the
gate renders every route at each viewport in Chrome and measures it. Defaults: 1440×1000 and 390×900, and none of these
is allowed:

- page errors, console errors, failed requests to the app, a blank page: one that paints no text and no element a person
  can see, whatever hidden elements its DOM holds;
- horizontal overflow, overlapping controls;
- controls without an accessible name, images without alt text, text below WCAG AA contrast, controls without a visible
  focus indicator, and on mobile, targets under 24 CSS px.

A view is measured up to 50,000 pieces of text and 10,000 controls, and its controls are focused one by one for up to 5
seconds a view and 2 minutes a check. On a page past one of these limits, the result names the view and the part left unmeasured and is at most Needs
review, unless every threshold that part decides is `null`. Contrast is measured for text on a solid color. Text over an
image or a gradient, or inside an element with an opacity or a filter, is not judged; `.chalko/ui/ui-check.json` counts it
as `contrast.skipped`.

Requests to other origins are blocked, except styles, scripts, fonts, images and media. Thresholds, data assertions and
journeys are set in the config; see [Configuration](CONFIGURATION.md). Screenshots and measurements are written to
`.chalko/ui/`.

A page Chalko finds but cannot render without `ui` settings, such as a Vite app whose dependencies are not installed, is
listed as not checked, so the result is at most Needs review. Make it renderable, configure `ui`, or set `"ui": false`
when the project has no UI to check. `chalko doctor` reports it too.

### Review

With `--agent claude|codex`, your own signed-in CLI reviews the changed files against the criteria files. With
`--visual-agent`, it reviews the screenshots. The reviewer gets no tools; what it may read is in its prompt. A source
finding counts only when it quotes a line of the file it names. `--max-calls` (default 8) bounds the reviewer calls per
prompt. A review call gets at most 5 minutes, and no more than what is left of the `--max-minutes` budget after the checks
plus a 60-second grace: the Stop hook is installed with a timeout of `--max-minutes` plus 120 seconds, and a review may use
the first 60 of them, so a slow check still leaves room for one; the rest is kept for the report and the state. A review
that would get less than 30 seconds does not run and is listed as not run. A criteria file left out of its prompt, or an
answer in another shape than asked for, also makes it count as not run.

## Statuses

| Status           | Meaning                                                                   | `chalko check` exit |
| ---------------- | ------------------------------------------------------------------------- | ------------------- |
| **Verified**     | everything ran and nothing is open                                        | 0                   |
| **Needs review** | something is open, or part of the work could not be checked               | 2                   |
| **Blocked**      | the gate could not verify the work: a check cannot run, the pin is broken | 3                   |

Exit 1 means the command itself failed. A problem that was already there before the session is reported as such; a
measured one (a security finding) is sent back once per cycle, and `--report-preexisting` only reports them.

## Accepting a finding

`chalko accept --id KEY --reason TEXT` accepts a review, visual or security finding from an interactive terminal. An
agent's shell tool usually has none, so accepting stays a deliberate act at a terminal. The check does not prove who is
typing: a process that opens a pseudo-terminal of its own gets past it. A failing check, an edited validator and a weakened test cannot be accepted. UI limits are
changed in `ui.thresholds` instead, where the pin makes the change visible.

## Files

- `.chalko/gate-report.md`, `.chalko/check-report.md`: the last report, for you to read.
- `.chalko/ui/`: screenshots and measurements of the rendered UI check.
- `~/.chalko/projects/<hash>/` (or `CHALKO_STATE_DIR`): rounds, snapshots, the config pin and accepted findings. It is
  outside the project, where the agent being gated does not write. A session's record holds one snapshot of the project
  and is at most 32 MiB. One that does not fit is kept without the statements of test files, so the regression rule
  reads earlier test files from Git, and failing that is cut down to the last commit, which the Stop reports. Holds are
  kept either way.

`CHALKO_GATE_ACTIVE` is set while the gate runs, so a check or reviewer that starts Chalko again does not gate itself.
Any error in the hook lets the agent stop, with a message that the work was not verified.
