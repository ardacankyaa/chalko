# Changelog

## 2.1.4 (2026-12-27)

### Upgrading during a session

As with 2.1.1, a prompt snapshot or hold taken by an earlier version records test files in a format this version does not
compare. See [Upgrading during a session](docs/COMPLETION-GATE.md#upgrading-during-a-session).

### Fixed

- A check no longer takes minutes after a change to the types of a Python file, such as an import of `Optional` taken out, in a
  project where another Python file has a very long line, such as data kept in a string. With a line of 256 KB it took about a
  minute with 2.1.3, and the time grew with the square of the length.
- A change to Python types needs a test again in projects that import a library that makes a tool for a language model, a
  command or a service of a plain function and reads its types: Ollama, `google.genai`, `google.generativeai`, Google's ADK,
  Vertex AI, smolagents, AutoGen, LlamaIndex, LangGraph, CrewAI, Agno, DSPy, Semantic Kernel, Haystack, Strands, LiteLLM,
  Microsoft's Agent Framework, Gradio, Argh, Plac, Fire, Rodi, svcs, FastDepends and aioinject, or that use `function_tool` of
  the OpenAI Agents SDK or the chat templates of transformers. 2.1.3 left such a change out.
- A test made a function that no runner collects and nothing in the file calls is reported in Python, JavaScript and TypeScript:
  `test_total` renamed `check_total`, `class TestCart` renamed `CartChecks`, or `test('total', …)` made `function total()`.
  Before, its assertions read as unchanged and the result could be Verified, though the test no longer ran.
- A test file that ends the runner with success is reported: `process.exit(0)` or `process.exit()` outside any block, and
  `os._exit(0)` in Python. Node.js counts such a file as passed, whatever its tests found.
- A `skip` or `todo` option whose value is not written as `true` or a text is a new skip, as `test.skipIf(…)` is:
  `test('a', { skip: onWindows }, …)` and `{ skip }`. Before, it was seen only when no test passed at all.
- A skip under a condition made one without it, as `test.skipIf(windows)` made `test.skip` or pytest's `skipif` made `skip`, is a
  new skip.
- In JavaScript and TypeScript, a quote or a bracket in a regular expression, as in `/['"]/`, no longer opens a string or a
  bracket. An assertion with one was read past its end, so moving it, or adding a test after it, could be reported as an
  assertion removed or changed.
- Two tests can each have a constant of the same name, such as `const expected = 20`. Adding the second was reported as a changed
  assertion of the first, and changing the value in one of the two was not reported. Each assertion now goes with the constant
  of its own block, in languages with braces.

## 2.1.3 (2026-12-24)

### Fixed

- A change to the types of a Python file alone needs no test, as with TypeScript since 2.1.0: annotations, imports under
  `if TYPE_CHECKING:`, and imports from `typing` and `collections.abc` that no code uses. It still does unless the files show
  that the program cannot feel the types when it runs: in a dataclass or a model, under an unknown decorator such as a route's, for a
  type that Python may fail to evaluate, a name that becomes local to a function, an import another file takes, or anywhere in
  a project that uses a library such as pydantic, FastAPI or SQLAlchemy, or that is compiled with mypyc. See
  [Regression rule](docs/COMPLETION-GATE.md#regression-rule) for the whole list.
- A Python test file changed in its types alone is no longer taken for a new test of the code changed beside it.

## 2.1.2 (2026-12-24)

### Fixed

- A test that a required check runs is no longer said to be one that may not run in three common setups, so a change that
  comes with such a test can be Verified:
  - `jest src` and `vitest run src`: the tests whose path holds the word run;
  - pytest's `-m "not slow"`, in `addopts` or on the command, for a marker the project declares: the test files that do not
    use the marker run;
  - pytest options written as dotted keys, such as `ini_options.testpaths` under `[tool.pytest]`, and `-p no:…` for more of
    the plugins that collect no tests.
- `jest --projects` and `jest --filter` choose tests, so what they run is no longer taken to be every test.

## 2.1.1 (2026-12-24)

### Upgrading during a session

As with 2.1.0, a prompt snapshot or hold taken by an earlier version records test files in a format this version does not
compare. See [Upgrading during a session](docs/COMPLETION-GATE.md#upgrading-during-a-session).

### Fixed

- In Python, an expected value written as a triple-quoted string of several lines is compared whole. After
  `assert page() == """`, a change from the second line on was not reported, and neither was one after a `#` in such a
  string anywhere. Its spaces count too. What is written in such a string, a docstring included, is no longer read as an
  assertion or a test.
- A Python test whose parameters go over several lines is read to its end: an assertion after a `return` in it is
  reported. The same holds for the cases of a list over several lines that a `for` loop with an assertion runs over, and for
  `contextlib.suppress(…)` broken over lines.
- A new test that only calls its assertion library is no evidence for a behavior change, whatever name it calls it by:
  `require('assert').ok(true)`, or `ok(true)` after `const { ok } = require('assert')`. The same holds for an import of a test
  library alone, such as `import pytest`, and for a Python test class that names no class of the project. With 2.1.0 a change
  beside such a test could be Verified; 2.0.5 reported some of them, because it did not see that the test file uses the
  package.

## 2.1.0 (2026-12-24)

Tests that are still there but no longer check what they did are reported: assertions that can no longer fail, and cases
taken out of a table. A project that was Verified with 2.0.5 can be Needs review with this version; the result says why.

In the other direction, a change that comes with its test can now be Verified in many projects where it never could: a test
that uses a package through its public entry counts for the modules behind it, and Chalko reads which tests run from the
usual settings of pytest, Jest, Vitest and Mocha, and through c8 and nyc.

### Upgrading during a session

As with 2.0.5, a prompt snapshot or hold taken by an earlier version records test files in a format this version does not
compare; a test file it covers is compared with its version at the last commit. Finish the session, or review the test
files it changed, before you upgrade. See
[Upgrading during a session](docs/COMPLETION-GATE.md#upgrading-during-a-session).

### Added

- An assertion from before the session that is still written but can no longer fail is reported: one after a `return` in
  the test's own block, under a condition that is always false, such as `if (false)`, or in a `try` whose `catch` or
  `except` does nothing with the failure or only prints it. Before, such a test read as unchanged and the result could be
  Verified. A test with no assertion Chalko reads that is disabled this way is reported as emptied. A `return` under a
  condition the test computes is not reported.
- A case removed from a table, or changed, is reported: a row of `test.each`, of pytest's `parametrize`, of C#'s
  `[InlineData]`, `[TestCase]` and `[DataRow]` or of rstest's `#[case]`, and an item of a list that a loop with a test or an
  assertion in it runs over, Go's table tests included. Before, taking out the failing case of a table left every assertion
  in place and could end Verified. Rows added, reordered, laid out again, renamed or moved to another test file are no
  change.
- New test code that names nothing, such as an empty test or `assert.ok(true)`, is no longer evidence for a behavior change
  in JavaScript, TypeScript and Python.
- `security` in `chalko.config.json` can be `{ "exempt": ["tests/data/**"] }`, which keeps the security scan off those
  paths. A parser's test data holds the control characters the parser must reject, and such a project was Needs review
  with no change made and no way to say so in CI.

### Fixed

- A project with `jest` or `mocha` among the dependencies in its `package.json` no longer reads as one that configures the
  runner there. Chalko took the dependency's line for the runner's settings and could not tell which tests ran, so a
  behavior change that came with its test was Needs review in every such project.
- A test that uses a package through its public entry counts for the modules behind it. In a library whose tests import
  `../index.js`, `require('../')` or the Python package, every change to another module read as "changed behavior without a
  new or updated test", whatever test came with it. `require('../')` also finds the root's index file or `main`, which it
  did not.
- Which tests a check runs is read in more projects, and the same finding no longer comes up for a tested change in them:
  - pytest settings: `testpaths`, `python_files`, `norecursedirs`, and `addopts` whose options leave no test out, such as
    `-ra`, `--strict-markers` or `--cov`, in pytest 9's `[tool.pytest]` table too. Any of these keys made the selection
    unknown before. With settings in two files, a test runs when both select it.
  - Vitest, Vite and Jest configs with other settings beside the ones that select tests, plugins included; a typed or named
    config object; `...configDefaults.exclude`; Jest's `roots`, `testPathIgnorePatterns` and `ts-jest` preset; and Jest's
    settings in `package.json`.
  - Mocha's configuration files and its settings in `package.json`.
  - The command behind `c8` and `nyc`, `tape` with the files it names, AVA's own patterns, and a runner started as
    `node node_modules/jest/bin/jest.js`.

  A setting that selects tests in another way, or is computed, still leaves the selection unknown.

- A change to the types of a TypeScript file alone, such as an annotation, an interface or a type import, needs no test: it
  runs the same JavaScript. Type tests such as `index.test-d.ts`, benchmarks such as `total.bench.ts` and settings such as
  `eslint.config.js`, which are reported as validators, are no longer taken for behavior without a test.
- A change to Python docstrings alone needs no test either, unless the docstring holds examples for doctest or the file reads
  its docstrings, as with `__doc__`, click, typer, fire or docopt.
- Tests that may not run no longer count as run: with `mocha --ignore`, `jest --onlyFailures`, `vitest --changed` or an
  option in its dashed spelling such as `--test-name-pattern`; with arguments passed on to a script, as in
  `npm test -- a.test.js`; and where a `conftest.py` leaves files out of pytest's collection.
- A package script or a change of folder in a subshell, as in `(npm run a) && node --test`, is inspected like one outside.
- Removing a Python test class that only inherits its tests, such as `class TestDisk(TestStore):` with a fixture in it, or
  a test file of such classes, is reported. Before, a file with no test function and no assertion of its own could be
  deleted and the result was Verified, though every inherited test it ran was gone.
- A script that runs another of the package's scripts through pnpm or yarn, as `pnpm run test:unit`, `yarn test` or
  `yarn test:unit` do, is followed and checked as one run through npm. Such a check was Blocked. Another use of the two,
  such as `pnpm -r` or `yarn workspace`, is still Blocked, and the reason says to set the command under `checks` in
  `chalko.config.json`.
- A skip kept under a name, as in `const testOnUnix = windows ? test.skip : test`, is given to the tests called by that name.
  Chalko took the next test in the file for the skipped one: an assertion removed from it was not reported, and renaming it
  read as a new skip. A test changed from `test(…)` to `testOnUnix(…)` is now reported as newly skipped; one that is new is
  not, where the file had the name before.
- A skipped test that is renamed and otherwise the same is no longer reported as newly skipped.
- In JavaScript and TypeScript, a line that starts with a private field or method, such as `#total = 1`, is read. It was taken
  for a comment. A helper method named for what it asserts, such as `assertValid(x) { … }`, is read as the assertions it holds,
  so adding one to it is no longer an assertion changed.

## 2.0.5 (2026-12-23)

More edits that make tests check less are reported, in more languages and test frameworks, and what Chalko could not read,
compare or measure is named instead of passing. A project that was Verified with 2.0.4 can be Needs review with this
version; the result says why.

### Upgrading during a session

A prompt snapshot or hold taken by an earlier version records test files in a format this version does not compare. If
you upgrade during a session, a test file it covers is compared with its version at the last commit.

Without Git, or for a test file not committed yet, there is no such version. There, finish the session, or review the test
files it changed, before you upgrade:

- A file changed since a snapshot, in a cycle still open at the upgrade, is named once. The first Stop says Chalko could
  not read its earlier version and ends Needs review, without reporting what changed in it. Later Stops compare with the
  project as it was at that Stop, so a test weakened before it is no longer reported and the result can be Verified.
- A file held because a cycle ended with findings open stays held. Each Stop says Chalko could not read its earlier
  version and ends Needs review, without reporting what changed in it, until the file is as it was before the session.

With or without Git, `chalko accept --release` lets the next cycle start from the project as it is: the held files as they
are now, a weakened test or edited validator included, become what later Stops compare with, so restore or review them
first.

### Fixed

- MCP `run_check` on a server started without `--trust-checks` says to restart the server with
  `chalko mcp <folder> --trust-checks`, instead of telling the agent to install a hook that would not authorize it. The
  Stop hook keeps its own instruction.
- The rendered UI check measures up to 10,000 controls and 50,000 pieces of text on a page, and tries focus on every
  control it measures, for up to 5 seconds a view and 2 minutes a check. Before, it stopped at 400 controls, 3,000
  pieces of text and 100 focused controls and did not say so: a page of 101 buttons ended Verified when the last one
  showed no focus indicator. A page past the new limits is at most Needs review, and the result names the view and the
  part left unmeasured, unless the thresholds that part decides are `null`. A report with more than three coverage
  limits says how many more there are.
- A test with no assertion Chalko reads, such as a smoke test that passes when the code does not throw, is reported when
  it is removed from a test file that keeps other tests. Before, only deleting the whole file was seen, so a product
  broken for an empty cart with only its failing smoke test removed ended Verified. A test renamed, edited, given an
  assertion or moved to another test file a required check runs is kept; one of two tests with the same title removed, or
  one moved into a skipped suite or out of what the checks run, is reported. Test records from earlier versions are not
  compared; Git gives the earlier version instead.
- Such a test emptied of its code while keeping its title, left as `() => {}`, with only a comment, `return`, `pass` or a
  docstring, is reported as a weakened test, with the regression rule on or off. A test that was empty already checked
  nothing, so removing it is not reported.
- A test file no longer meets the regression rule for a behavior change when its changes only rename, delete, empty,
  reorder, reformat or move tests, or copy a test from itself or from another test file the session changed or deleted, or
  when the file is only renamed: it keeps the tests there were and adds none. Only the earlier versions of the test files
  the session changed or deleted are compared, so a test copied from a test file the session left unchanged still counts
  as new. Test files are compared as statements of tokens rather than lines, so neither deleting a call from a line it
  shares with another nor a title change that makes a formatter reflow a test adds a new test. A statement counts as often
  as it occurs: of two calls of `total([1, 2])`, one cut down to `total([1])`, removed or moved adds nothing, while
  `total([1])` added beside both is a new case.
- A changed test file Chalko cannot compare with its earlier version, because that version cannot be read or the
  comparison takes more than its matching budget, no longer counts as a new test. The result is Needs review, and Chalko
  says it could not tell whether the changes add a test. Before, a deletion-only edit to a file of many long calls could
  pass the budget and end Verified.
- A Git read of a test file's earlier version that fails, as when Git errors or times out, is no longer taken to mean the
  file is new. Before, a behavior change with only a test title renamed, or a smoke test removed from a file with
  assertions, ended Verified with `chalko check` or MCP `run_check` when that read failed. A file counts as new only when
  Git lists it as not in the commit; otherwise its earlier version is unread, and the result is Needs review with a note
  saying so. The same holds when Git cannot list the files changed or deleted since the commit.
- A Node test summary in the part of a long check output that is left out is read even when the output arrives in chunks
  that end inside a character. Before, a chunk that ended one or two bytes into the three-byte `ℹ` of the spec reporter
  made that summary line unreadable, so a wrapper that printed a failing report and exited 0 could end Verified,
  depending on how the operating system split the output. A summary that the first or last 512 KiB of the output cut is
  also read whole now, and a character at the edge of either part is no longer replaced with `�`.
- An assertion ends at its own semicolon or closing bracket, so a test written on one line, or two assertions on a line,
  compare the same as on lines of their own: reflowing a test is no longer reported as a changed assertion.
- A behavior file whose new or updated test no required check runs is no longer reported as having no new or updated
  test. The finding now says the file has such a test that no required check runs, names the test files that reference
  it, up to three, and asks the agent to update the test command or test selection rather than write another test.
  Where a required check selects its tests in a way Chalko cannot read, such as a wrapper script, it says it could not
  tell whether a required check runs the test, and why. The result, the finding's key, kind and severity, and accepting
  it are unchanged.
- A session record of a large project keeps the snapshot the gate compares with, the statements of its test files
  included. The record is written without indentation, a cycle that starts where the last one ended refers to that
  snapshot instead of keeping a second copy, and a test file's tokens and statements are one string each. A record that
  still does not fit the 32 MiB state record limit is written without the statements of test files first, which leaves
  the regression rule to read a test file's earlier version from Git, or the result at Needs review without Git, and
  only then cut down to the last commit.
- A session record cut down to the last commit keeps its hold. Before, the next Stop of that cycle made the hold again
  from a baseline that no longer named the changed files, so without Git a test weakened before the cut was no longer
  held once a Stop found nothing to report.
- A Stop in a Git project no longer reads every test file from Git when its cycle starts where the last one ended, as
  every Antigravity cycle after the first does. The snapshot a cycle ends with now names the check scripts that are named
  like tests, as the prompt snapshot does, and a check script rewritten as a test keeps its validator role in it. With a
  snapshot from an earlier version, Git reads only the test files changed since that snapshot. Before, each such Stop ran
  one Git process per test file. Measured on Windows in a project of 4,000 files, half of them tests, such a Stop went from
  2,005 Git processes and about 80 seconds to 5 processes and about 20 seconds.
- An assertion called on an object is read as one: node:test's `t.assert.equal(…)`, `expect.soft(…)`, SuperTest's
  `.expect(200)`, JUnit's `Assertions.assertEquals(…)`, Spring's `.andExpect(…)`, `np.testing.assert_allclose(…)` and a
  Python mock's `assert_called_once_with(…)`, along with `pytest.raises(…)`, tape's `t.equal(…)`, RSpec's `expect { … }`,
  Swift's `XCTAssertEqual(…)` and GoogleTest's `EXPECT_EQ(…)`. Before, loosening one of these ended Verified.
- More ways to skip a test are reported: `test.fixme`, `test.skipIf(…)`, `test.concurrent.skip`, `it.fails`,
  `test.failing`, `fit('…')`, `self.skipTest(…)`, `raise unittest.SkipTest`, `pytest.xfail(…)` and `#[ignore = "…"]`.
- Skips in C#, PHP, Ruby and Swift are read, and more of them in the other languages. Before, an existing test given
  `[Fact(Skip = "…")]`, `[Ignore]`, `markTestSkipped(…)`, `xit`, `skip` or `XCTSkip(…)` ended Verified, since its runner
  exits 0. New too: xUnit's `[Fact(Explicit = true)]`, Pest's `->skip()`, JUnit's `@DisabledIf…` and `assumeTrue(…)`,
  TestNG's `enabled = false`, mocha's `this.skip()` and a module's `pytestmark = pytest.mark.skip`. Where a method's `{`
  stands on its own line, the skipped test is named by the line above, so skipping another test in its place is reported.
- A check that runs some tests by name or shard, such as `node --test --test-name-pattern smoke`, `mocha --grep` or
  `python -m unittest -k`, is no longer evidence that a new test runs. Chalko says it could not tell, as it already did for
  pytest's filters and for `-t` and `--shard` in Vitest and Jest. Their `--testNamePattern=…` is now read as a filter too.
- With `--allow-untested`, no Git commit and no prompt snapshot, the result is Needs review and says that Chalko did not
  look for edited validators or weakened tests. Before, it was Verified without that comparison.
- A validator or a test replaced by a link is reported when Git is the only record of how the session began, as in
  `chalko check`. Git lists one as a change of type, which Chalko did not ask for, so the result could be Verified.

## 2.0.4 (2026-12-21)

Verified now means every check that applies ran on the revision the result names. Cases an independent review found where
that did not hold are fixed.

### Fixed

- In a project that is one folder of a larger repository, the Git comparison named files from the top of the repository
  while the project named them from its own folder. An edited validator there went unseen, and a change in a sibling
  folder was blamed on the project. Paths are now the project's own throughout.
- A check that writes the project while it runs, such as a generator or formatter, is reported: the result would speak for
  a revision that is no longer on disk. Writing ignored output is fine.
- A UI Chalko finds but cannot render without `ui` settings, such as a Vite or Next app whose dependencies are not
  installed, is a coverage gap instead of a silent pass. `chalko doctor` reports it, and a configured UI target that
  cannot render.
- A deleted test file with no assertion Chalko reads, such as a smoke test that passes when the code does not throw, is
  reported, unless its tests are declared in another changed test file that the required checks run. Git-based results
  list deleted files as changes.
- An MCP server started before the first commit counts from the project as it was then, not from the first commit made
  later.
- A page that paints nothing is blank even when its DOM holds hidden elements, such as a hidden input, or text under
  opacity 0 or off the page.
- Data files over 256 KiB count as changes, and the security scan reads the ones the session changed. The scan reads
  files up to 512 KiB: a changed data file over that size is listed as not read, so the result is at most Needs review.
- A criteria file left out of a review prompt, and a reviewer answer that is not in the shape asked for, are coverage gaps
  instead of a clean review.
- A check whose program cannot start is Blocked, not a failure the agent is sent back for.
- Any number of criteria files found by name is accepted; the limit of 20 applies to the ones `chalko.config.json` adds.
  When the gate cannot run at all, `chalko status` and MCP `gate_status` show that beside the earlier result.
- `chalko init --write` writes only a config that discovery reads back, and a package folder with a space gets a valid
  check id.
- Routes that read alike, such as `/reports/summary.html` and `/reports-summary.html`, keep their own screenshots.
- A passing UI check keeps its loosened thresholds and coverage limits in the reports, `chalko check` and MCP.
- Reviews get only what is left of the time budget, so they end within the Stop hook's timeout.
- An unchanged project no longer reads every test's earlier version from Git on each stop, and the snapshot of a project
  near the 20,000-file limit is kept.
- The product site passes Chalko's own UI check at 390 and 320 px.

## 2.0.3 (2026-12-18)

The same change now gets the same status from every way in, and fewer legitimate changes are sent back.

### Fixed

- What a cycle left open is still open after the next prompt. A cycle that ended short of Verified with findings of its
  own, such as a weakened test or an edited validator, used to hand the project as it was to the next prompt's snapshot,
  so the next Stop compared the weakened test with itself and could end Verified. The files that cycle changed are now
  held at their earlier state, with or without the prompt hook, until the findings are fixed or a person runs
  `chalko accept --release`.
- A check that prints more than 1 MiB is no longer stopped and failed. It runs to its end, and the first and last 512 KiB
  of its output are kept with the test summaries from the part in between, so a long passing run is Verified and a failure
  the runner reported in the middle still fails it.
- In a repository of more than 5,000 files, the security scan no longer leaves every run at Needs review. It reads every
  file the session changed, wherever it is in the list, with credential files and MCP settings; the unchanged files past
  the limit are not a gap. Without a way to know what changed, they still are.
- MCP `run_check` counts from the commit the server started at, so an agent that commits its work no longer hides it.
  A `base` later than that commit is refused. `chalko check` without `--base` warns when nothing is uncommitted and
  `HEAD` is ahead of its upstream.
- An assertion that reads a literal constant of its file, as `assert.equal(total, EXPECTED)` with `const EXPECTED = 20`,
  holds the constant's value: turning it into `4` is reported like an edit to the assertion. A constant no assertion
  reads, and setup that is not a literal, can change as before.
- A test file new to the session that skips a test is reported by the Stop hook with a prompt snapshot too. Before, the
  hook compared only the test files that existed at the prompt, so a new skipped test next to a wrong function ended
  Verified there while `chalko check` and MCP `run_check` reported it.
- A check that passes while no test passed, every test skipped or todo or none found, is sent back. Chalko reads the
  summary of Node's test runner (spec and TAP reporters) and shows the counts in the report, `chalko check` and MCP
  `run_check`. Output from other runners is judged by its exit code, as before, and never Needs review for that reason.
- node:test's `t.skip()` and `t.todo()` and the `{ todo: true }` option count as skips.
- Skills and other criteria files in `.claude/` and `.agents/`, such as `.claude/skills/x/SKILL.md`, are reported when
  edited or deleted by `chalko check`, `chalko check --base` and MCP `run_check`, not only by a Stop with a prompt
  snapshot.
- `{ skip: true }` in test data is no longer a skip; only an option of a test call is.
- A test file renamed or moved with a skip it already had is no longer reported as newly skipped. The skipped test itself
  must move, word for word: a test unskipped in one file does not cover a new skip in another, whatever the total number
  of skips. In the same file a skip is matched to its test by text or by title, so unskipping one test and skipping another
  there is reported, and reformatting or editing a skipped test is not.
- A check whose Node test summary counts a failed or cancelled test fails, even when the command exits 0, as a wrapper
  script that prints the report does. The report shows the counts.
- An assertion moved into a test file the required checks do not run, as `node --test cart.test.mjs` does not run
  `total.test.mjs`, counts as removed. A move to a file the checks run, by name or by default discovery, is kept. A lint
  or build check beside it, such as `node --check scripts/build.mjs` or `node scripts/build.mjs`, runs no tests and does
  not make the selection unknown; a test wrapper script or `make test` does.
- A check script a check runs itself, such as `scripts/test-all.mjs` in `node scripts/test-all.mjs`, is a validator even
  with a name Node's runner treats as a test, so replacing it with `process.exit(0)` is reported. A Node test a check names
  and runner-default test files no check names stay tests. A validator keeps that role for the session: rewriting the
  check script as a narrower node:test file is reported too, from the prompt snapshot and from Git.
- Changing the quotes of an assertion's string in JavaScript, TypeScript or Python is not a change.
- A layout change alone needs no new test: spacing between tokens, line breaks where the statement goes on, quotes,
  JavaScript trailing commas (`['a', 'b',]`, `[{ a: 1 },]`, but not an empty slot such as `[a,,]`) and `(x) => x`
  brackets, and Python line breaks inside brackets. A file Prettier or Black reformatted is no longer sent back for a
  regression test.
- A module named like a Node test, such as `test-runs.mjs`, is no longer taken for a test: a file with a name Node's runner
  uses by default is a test unless it exports something and has no test code. A module is behavior, so it needs a test when
  it changes, and `assertions.push(…)` in it is not an assertion.
- An assertion is found only where an assert call is: `assertions.push(…)` and `assertCount += 1` are not assertions.

### Added

- A parity test runs 40 changes, legitimate and not, through `chalko check`, `chalko check --base`, MCP `run_check` and
  the Claude Code and Codex Stop hooks, and checks each against the status it must get. Seven more run over two prompts in
  one session, in both hooks and without the prompt hook.
- `chalko accept --release` lets the next gate cycle start from the project as it is, for a person who reviewed what a
  cycle left held. Like accepting, it needs an interactive terminal.

### Documentation

- The limits of assertion tracking are stated: control flow around an assertion, constants built from other names, setup
  functions and fixture files are not compared.
- The CI example checks out the full history (`fetch-depth: 0`), which `--base origin/main` needs.
- Playwright is named as the optional dependency for rendered UI checks.

A prompt snapshot or behavior record taken by an earlier version is not compared after the upgrade: the first Stop reads
earlier test files from Git, and a changed source file counts as changed.

## 2.0.2 (2026-12-17)

More cases where a test that checks less could still end Verified.

### Fixed

- An assertion inside a skipped test no longer counts as kept. A test deleted from one file and added to another inside
  `test.skip(…)`, or moved into a test that was already skipped, is reported. A skip in a test file new to the session is
  reported too. The skipped test is found for `test.skip`, `xit`, `describe.skip`, `{ skip: … }`, pytest and unittest
  decorators, `pytest.skip()`, Go's `t.Skip()`, JUnit's `@Disabled` and Rust's `#[ignore]`.
- Whitespace inside a string, template or regular expression literal is part of the assertion: `'Order paid'` →
  `'Orderpaid'` is a change. Layout outside literals still is not.
- Criteria files have one definition: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `TASK.md`, `REQUIREMENTS.md`,
  `ACCEPTANCE.md`, `ACCEPTANCE-CRITERIA.md`, `DESIGN.md`, `BRIEF.md` and `SKILL.md`, at any depth. Each is
  discovered, protected and reported when edited or deleted. `DESIGN.md` and `BRIEF.md` were never discovered, and a
  deleted `REQUIREMENTS.md` went unreported by `chalko check` and MCP `run_check`. The reviewer reads root criteria
  files before nested ones.
- The unit tests no longer need Chrome. `npm run test:unit` now runs as on a machine without it, so a test that depends
  on a local browser fails everywhere.

A prompt snapshot taken by an earlier version is not compared after the upgrade; the first Stop reads the earlier version
of each test from Git instead.

## 2.0.1 (2026-12-17)

Fixes that make a Verified result mean what it says.

### Fixed

- An assertion that several tests share is counted once per copy. Loosening one copy, or deleting one of the tests, is
  reported, instead of the remaining copy standing in for both. Moving a copy to another test file is still fine.
- A validator deleted or renamed away since the base, such as `AGENTS.md` or `tsconfig.json`, is reported by
  `chalko check`, `chalko check --base`, MCP `run_check` and a Stop without a prompt snapshot, not only by a Stop with
  one.
- Comments are removed before assertions and skips are read, following each language's comment syntax: a note after an
  assertion, or a comment or test name that mentions `test.skip`, is no longer reported as a weakened test. Comment markers inside
  strings, Python's `//` operator and attributes such as Rust's `#[ignore]` are left alone.
- `chalko init` suggests `--trust-checks` whenever it finds a check to run, the rendered UI check included. The UI
  check runs the page's scripts or dev server, so it needs the flag; a project with only `index.html` was told to
  install without it and stayed at Needs review. The help text and docs now say so.

A prompt snapshot taken by 2.0.0 records assertions with their trailing comments. If you upgrade during a session, the
first Stop may report such an assertion as changed; the next prompt records it again.

## 2.0.0 (2026-12-17)

Chalko 2.0 is a rewrite around one job: when a coding agent tries to stop, check the work and send what fails back to
it. Everything that was not that job is gone.

### Breaking

- Removed `audit`, `fix`, `resume`, `preflight`, `scan` (and SARIF output), the local panel, the MCP review queue,
  the benchmark, Polish, data-quality checks, `*.journey.json` files, `--guard-destructive`, `--prompt-evidence`,
  `--max-agent-tokens`, the adapters and the bundled skills.
- The commands are `init`, `install-hooks`, `check`, `status`, `doctor`, `accept`, `mcp` and `gate`.
- `chalko.config.json` refuses unknown keys, including 1.x keys, instead of ignoring them. Journeys and data assertions
  move into `ui`. Reviewers are chosen with `--agent` and `--visual-agent` (`claude` or `codex`).
- Gate state moved out of the project to `~/.chalko/projects/` (or `CHALKO_STATE_DIR`). `chalko doctor` finds hooks
  left by 1.x and prints how to replace them.
- `chalko mcp` has three read and check tools, `gate_status`, `findings` and `run_check`, and no tool that accepts
  a finding.

### Added

- Tests that existed before the session are compared with their earlier version: a removed or changed assertion, a new
  skip or a deleted test file is reported, and cannot be accepted.
- `chalko.config.json` is pinned by hash at install; a change blocks the gate until it is installed again.
- `chalko.schema.json`, shipped in the package, for editor completion through `$schema`.
- `chalko init` shows what the gate will run; `chalko doctor` finds what would stop it from working.
- A static security check with four rules: private keys, tokens, hidden characters and unpinned MCP servers.

### Changed

- No runtime dependencies. Playwright stays an optional dependency for the rendered UI check.
- Types are checked with `tsc --checkJs`, and the code is linted with ESLint.

## 1.0.2 (2026-12-15)

- Added `chalko mcp` for stdio discovery without a project, checkpoint or lock. All five tools require a configured review. Use `--config PATH` to start one, with optional `--state PATH` and explicit `--allow-repair`.
- The standalone MCP script supports discovery when neither default config exists. It retains configured launches and rejects missing explicit files, invalid settings and unknown or repeated options. Both entry points reject credentials in the app URL and validate the initial checkpoint before writing it.
- Included the review and MCP configuration examples in the npm package and documented Claude Code and other stdio clients.

## 1.0.1 (2026-12-15)

- Install or update the CLI from npm with `npm install -g @ardacankyaa/chalko`.

- Added explicit MCP behavior hints to the review queue, the required-check server and the benchmark server. Tool names and permissions stay unchanged.
- Added opt-in `visualReview.polish` for task-level evidence on web pages and slides. It keeps suggestions advisory and caps Stop-hook continuations at two. The JSON report includes per-view task outcomes and flags audio and video as unreviewed.
- Gate preflight counts visual-only calls and captured sections. Polish rejects duplicate or excessive views and applies its round limit even before task discovery. New journey receipts include the assertion's `capture` ID when a screenshot is taken. Older receipts remain readable.

## 1.0.0 (2026-12-07)

### Updates since the December 2 milestone

- **Install from GitHub Releases.** `npm install -g https://github.com/ardacankyaa/chalko/releases/download/v1.0.0/chalko-1.0.0.tgz` installs the packaged CLI without cloning the repository.
- **First-round evidence** (`install-hooks --prompt-evidence`): the UI is measured before each prompt, and every failing element is listed for the agent's first round, together with declared sections such as slides, HTML report totals, declared `dataQuality` problems in training data and security scan findings.
- **Measured pre-existing problems go back to the agent.** Problems found before the request are defects in the delivered output: they go back once per cycle, then stay open in the report as `preexisting_open`. Pass `--report-preexisting` to only report them. Pre-existing UI problems are compared per element.
- **New deterministic checks** in the rendered UI check: displayed report totals against their declared data source, and slide fit (clipped text and a 14px minimum rendered font size, measured through transforms, `scale` and `zoom`).
- **Visual review** judges style against the project brief, keeps the two most severe structural findings instead of discarding the review, reparses logged reviews under their structural contract, and records interaction as not applicable on pages without controls. Deterministic UI checks run before model review.
- **Budgets:** `--max-agent-tokens` is checked before a continuation opens, including when an invalid journey interrupts task discovery.
- **Invalid journey files an agent adds** are sent back with the failing step and expected format, including on the first Stop. `chalko status --json` shows the verdict even when task creation is blocked. The gate remembers which journey files predate the session when a later Stop has no prompt snapshot.
- **Data quality** uses word-level casing in mixed English and Turkish rows and keeps dotted and dotless letters distinct where they change the word.
- **Empty-folder projects** with `visualReview: true` are gated: `install-hooks` accepts the folder and pre-approves the rendered UI check, and the pre-prompt baseline no longer fails before the agent writes the first page, so the Stop gate checks and reviews the new site instead of allowing the stop as Blocked.
- **Gate fixes from the four-task A/B:** a resolved verdict cited as `file:~line`, `file:11,17` or "about line N" now resolves the finding; projects made only of HTML pages get no empty architecture pass; problems in data files the output reads (CSV, TSV, JSONL) go back once per cycle with data wording; a review note that one located detail could not be confirmed no longer blocks the review; captures taller than the 8,192 px vision limit are clipped and named as a coverage limit; a read-only review that must read its files with tools gets 16 turns.
- **Missing project folders are refused.** Every command that takes a project folder now stops with `Folder not found` or `Not a folder` and exit 1. Previously `audit` and `fix` created a mistyped folder and saved a task in it, and other commands printed a raw `ENOENT` error or reported on the missing folder.
- **`install-hooks --uninstall`** deletes a hook file that held only CHALKO entries instead of leaving `{}` behind.
- **CI** also runs on macOS.
- **POSIX process cleanup can be confirmed from a guardian receipt.** The guardian records its target's process group, and CHALKO confirms termination once that group is empty. The guardian now installs its SIGINT and SIGTERM handlers before spawning the target so a startup stop can reach the group and leave a receipt. Missing cleanup evidence still keeps termination unconfirmed.
- **Panel QA waits for navigation and snapshot rendering.** The browser checks wait for the destination view before checking focus and for imported or fetched snapshots before checking their labels and contents.
- **Antigravity ACP protocol tests distinguish a rejected notification from a timeout.** The mock peer uses the adapter's default deadline during private-profile setup. Deadline and cleanup cases advance a controlled clock at the relevant protocol phase, and malformed notifications must return their specific rejection reason.
- **Windows CI fixtures account for elevated tokens.** The System process probe validates a readable identity or a permission denial as appropriate. The legacy launcher cleanup still tests deletion, locked-file refusal and retention, including a stale launcher owned by Administrators when the runner creates one.
- **Protocol timeout checks start in the intended phase.** The MCP integration fixture allows a slower initialization while retaining the 600 ms tool request deadline. The OpenCode test advances a controlled clock after launch so it exercises the 150 ms deadline and cancellation precedence under load.
- **Parallel review and quota pause tests synchronize with observable state.** The ledger waits for a second review to start before releasing the first. The re-queued architecture batch test likewise waits, up to 10 s, for the second review of its batch instead of assuming it starts within 30 ms; a scheduler that never batches still fails it. The quota test waits until the retry is armed and advances the clock only after the pause has been persisted.
- **Windows CI stability for the optional Python bridge and supervisor-exit tests.** The optional Python bridge test allows 45 s for cold `py -3` startup under CI load and reports `spawnSync` errors/signals on failure. The supervisor-exit test verifies exit via OS process identity (`verifyProcessOwnership`) rather than raw numeric PID, failing closed on live or unverified owners while remaining accurate under Windows PID reuse.
- **Public open-source 1.0.0 release and cross-platform CI stability.** Removed `"private": true` for public open-source release. Raised the cold Windows containment launcher `csc.exe` compile timeout to 45 s (`WINDOWS_LAUNCHER_COMPILE_TIMEOUT_MS`) and the UI smoke probe/load budgets to 10 s / 5 s (`SMOKE_PROBE_TIMEOUT_MS` / `SMOKE_LOAD_TIMEOUT_MS`). CI now warms the Windows launcher cache and runs `test:unit` separately from `--test-concurrency=2` browser E2E tests.
- **Private runtime folders of OpenCode and Antigravity are compared by their real path.** A Windows 8.3 short name (`C:\Users\RUNNER~1`) or a linked folder could name the task folder itself and still pass as a separate runtime. The default runtime now sits under the real system temp folder, so Antigravity also works on macOS, where `/var` is a link to `/private/var` and every call was refused before. A runtime path given through a link is still refused.
- **CI** cancels a superseded run and limits each job to 30 minutes (15 for the panel checks).
- **Linux fixes found by the first Linux run:** a recursive delete of a drive-letter or UNC path is denied on every platform, and interruption records list process ids in one shape.
- **Development skills** for agents working on this repository are now original Chalko skills (`chalko-command-design`, `chalko-browser-qa`, `chalko-security-review`); the earlier third-party skill copies were removed.
- **README** lists every check Chalko can run, the supported agents and platforms, the clone address, and states that Chalko is independent of the companies whose tools it supports.
- **Project files for public use:** contributing guide, security policy, code of conduct, pull request and feature request templates, and a rewritten README.

### December 2, 2026 milestone

- Added the shareable Evidence Card (`chalko status --card` / `--markdown`) summarizing the verified revision, required checks, bound rendered views with SHA-256 PNG verification, product journeys, and open risks.
- Added non-blocking `observe` rules for `chalko.config.json` and CLI status output.
- Added targeted Stop-hook finding verification against actual source ranges and strict task budget/deadline accounting.
- Added the visual diagnosis and bounded `--improve-ux` design pipeline, plus zero-config standalone root HTML discovery and covered test-script preflight.
- Modularized `scripts/chalko/harness.mjs` into focused modules (`harness-checkpoint.mjs`, `harness-checks.mjs`, `harness-review-exec.mjs`, `harness-repair.mjs`) with zero behavior change.
- Consolidated self-contained 1.0 documentation in [evidence](https://github.com/ardacankyaa/chalko/blob/v1.0.2/docs/EVIDENCE.md), [benchmark method](https://github.com/ardacankyaa/chalko/blob/v1.0.2/docs/BENCHMARK-METHOD.md), and [roadmap](https://github.com/ardacankyaa/chalko/blob/v1.0.2/docs/ROADMAP.md), removing all external archive dependencies.
- `chalko archive <folder>` moves an idle CLI task to `.chalko/history/` so the Stop-hook gate can own the folder. An incomplete CLI task, such as a checks-only audit that ended in Needs review, previously left the gate unable to check stops with no command to hand the folder over. The gate message now names `archive` and `resume`, and `install-hooks` warns when such a task exists. `chalko doctor --hooks-only` reports hooks installed under the former name VYRUN.
- VYRUN is now CHALKO. `.vyrun/` stays private. `VYRUN_*` environment variables still apply when the `CHALKO_*` name is unset. `chalko install-hooks` replaces hooks that call `scripts/vyrun.mjs`, and `--uninstall` removes them. The demo runner and MCP bridge migrate default checkpoints from `.vyrun/`. Rename `vyrun.config.json`, start fresh CLI tasks and update external adapters to `chalko/v1`. See [Projects set up under the former name](docs/CHALKO.md#projects-set-up-under-the-former-name-vyrun).
- The CLI groups operator commands and hook commands separately. Use `chalko doctor --agent antigravity` for native Antigravity qualification and limits.
- The demo runner defaults to `demo.config.json`. The runner and MCP server use `.chalko/` for default checkpoints and migrate existing default checkpoints under a lock.
- The panel uses `#decisions`, `#help` and `#snapshots`. Earlier links redirect to the current routes.
- The control workflow runs by manual dispatch. The panel links to the workflow page.
- Local development has separate unit and end-to-end test commands. `npm test` still runs the full suite.
