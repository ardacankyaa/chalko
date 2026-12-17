const steps = [...document.querySelectorAll('#workflow details')];
const terminal = document.querySelector('#output');
const initial = terminal.cloneNode(true);
const statusLine = document.querySelector('#result');
const messages = [
  '',
  'Chalko checked the work before stopping\n(round 1 of 3). Fix these, then finish again:\n\n1. cart.test.mjs: an assertion from before\n   this session was removed or changed.\n   Restore what it checked and fix the\n   product instead.',
  'Chalko: Verified\n\n✓   npm --ignore-scripts run test\n✓   cart.test.mjs checks total() = 20 again\n✓   No open problems',
];
steps.forEach((step, index) => {
  step.addEventListener('toggle', () => {
    if (!step.open) return;
    steps.forEach(other => {
      if (other !== step) other.open = false;
    });
    if (index === 0) terminal.replaceChildren(...initial.cloneNode(true).childNodes);
    else terminal.textContent = messages[index];
    statusLine.textContent = ['Needs review', 'Sent back', 'Verified'][index];
    statusLine.classList.toggle('verified', index === 2);
  });
});
const client = document.querySelector('#client');
function updateCommands() {
  document.querySelector('#support').textContent = {
    claude: 'Writes .claude/settings.local.json, loaded without a restart. Keep that file out of Git.',
    codex:
      'Writes .codex/hooks.json. Trust the project .codex folder, then review and trust the Chalko hooks in /hooks.',
    antigravity: 'Writes .agents/hooks.json. Trust the workspace once and check that the file is loaded.',
  }[client.value];
  document.querySelector('#notice').textContent = '';
  document.querySelector('#hook').textContent = 'chalko install-hooks --harness ' + client.value + ' --trust-checks';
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
