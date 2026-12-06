import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPORTS, exportSkill } from '../src/exports.mjs';
const repo = fileURLToPath(new URL('../', import.meta.url));
test('native export formats retain their discovery metadata and valid CLI reference links', () => {
  const standard = exportSkill('standard').content;
  assert.match(standard, /^---\nname: harness-review\ndescription: .+\n---\n/);
  assert.match(exportSkill('cursor').content, /alwaysApply: false/);
  assert.equal(exportSkill('codex').path, '.agents/skills/harness-review/SKILL.md');
  assert.equal(exportSkill('claude').path, '.claude/skills/harness-review/SKILL.md');
  assert.equal(exportSkill('antigravity').path, '.agents/skills/harness-review/SKILL.md');
  for (const id of ['standard', 'codex', 'claude', 'antigravity', 'cursor', 'generic']) {
    const exported = exportSkill(id);
    const match = exported.content.match(/\[CLI reference\]\(([^)]+)\)/);
    assert.ok(match, id + ' includes CLI reference link');
    const target = resolve(repo, dirname(exported.path), match[1]);
    assert.equal(target, resolve(repo, 'docs/CHALKO.md'), id + ' CLI link resolves to docs/CHALKO.md');
    assert.equal(existsSync(target), true);
  }
  assert.ok(EXPORTS.every(e => exportSkill(e.id).content.length > 0));
});
test('MCP export contains a stdio server entry and no credentials', () => {
  const config = JSON.parse(exportSkill('mcp').content);
  assert.equal(config.mcpServers.chalko.command, 'node');
  assert.equal(config.mcpServers.chalko.args[1], '--config');
  assert.equal(config.mcpServers.chalko.env, undefined);
});
