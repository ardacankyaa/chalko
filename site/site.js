const steps = [...document.querySelectorAll('#workflow details')];
const terminal = document.querySelector('#output');
const initial = terminal.cloneNode(true);
const statusLine = document.querySelector('#result');
const messages = [
  '',
  '↳ Return to the current session\n\n    After paying €3 for tea,\n    update the €8 balance to €5.\n\n    Recheck the payment flow.',
  'Gate report\n\n✓   Split payment\n    Remaining   €5\n✓   Required checks passed\n✓   Declared reviews complete',
];
steps.forEach((step, index) => {
  step.addEventListener('toggle', () => {
    if (!step.open) return;
    steps.forEach(other => {
      if (other !== step) other.open = false;
    });
    if (index === 0) terminal.replaceChildren(...initial.cloneNode(true).childNodes);
    else terminal.textContent = messages[index];
    statusLine.textContent = ['Needs attention', 'Repair requested', 'Verified'][index];
    statusLine.classList.toggle('verified', index === 2);
  });
});
const client = document.querySelector('#client');
function updateCommands() {
  document.querySelector('#support').textContent = {
    claude: 'Claude Code uses a project Stop hook in .claude/settings.local.json.',
    codex: 'Interactive Codex sessions use .codex/hooks.json. Headless codex exec runs use the supervisor.',
    antigravity:
      'Antigravity uses .agents/hooks.json. Start with deterministic checks. Run chalko preflight --verbose --agent antigravity to check native model support on your machine.',
  }[client.value];
  document.querySelector('#notice').textContent = '';
  document.querySelector('#preview').textContent =
    'chalko preflight . --entry gate --agent ' + client.value + ' --checks-only';
  document.querySelector('#hook').textContent =
    'chalko install-hooks . --harness ' + client.value + ' --checks-only --trust-checks --dry-run';
}
client.addEventListener('change', updateCommands);
updateCommands();
for (const button of document.querySelectorAll('.command button')) {
  button.addEventListener('click', async () => {
    const code = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
      document.querySelector('#notice').textContent = 'Command copied.';
      setTimeout(() => {
        button.textContent = 'Copy';
      }, 1800);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.querySelector('#notice').textContent = 'Command selected. Copy it with your device’s copy command.';
      button.textContent = 'Selected';
      setTimeout(() => {
        button.textContent = 'Copy';
      }, 2200);
    }
  });
}

const examples = document.querySelectorAll('#demo details');
function showEvidence() {
  for (const example of examples) if (location.hash === '#' + example.id) example.open = true;
}
showEvidence();
window.addEventListener('hashchange', showEvidence);
const films = document.querySelectorAll('#demo video');
for (const film of films) {
  film.addEventListener('play', () => {
    for (const other of films) if (other !== film) other.pause();
  });
}
for (const example of examples) {
  example.addEventListener('toggle', () => {
    if (!example.open) example.querySelector('video').pause();
  });
}
