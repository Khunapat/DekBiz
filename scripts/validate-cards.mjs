// Check every card the bot can send, without sending anything.
//   node scripts/validate-cards.mjs
// Step 1 (always): an offline check against LINE's published Flex rules (no network).
// Step 2 (when LINE_CHANNEL_ACCESS_TOKEN is in the env or in .env): ask LINE itself,
//   through https://api.line.me/v2/bot/message/validate/reply, which costs no messages.
// Exit code 1 when any card fails either step.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { samples } from './samples.mjs';
import { checkMessage } from './flex-check.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fromDotEnv = (key) => {
  const f = join(root, '.env');
  if (!existsSync(f)) return '';
  const line = readFileSync(f, 'utf8').split('\n').find((l) => l.startsWith(key + '='));
  return line ? line.slice(key.length + 1).trim() : '';
};
const token = process.env.LINE_CHANNEL_ACCESS_TOKEN || fromDotEnv('LINE_CHANNEL_ACCESS_TOKEN');
const cards = samples(process.env.PUBLIC_URL || 'https://example.com', process.env.BOT_NAME || fromDotEnv('BOT_NAME'));

let bad = 0;
for (const s of cards) {
  const problems = checkMessage(s.message);
  if (!problems.length) continue;
  bad++;
  console.log(`   ✗ ${s.title} (offline check):\n       ${problems.join('\n       ')}`);
}
if (bad) { console.error(`${bad} card(s) break LINE's rules`); process.exit(1); }
console.log(`   ✓ ${cards.length} cards pass the offline check`);

if (!token) {
  console.log('   LINE_CHANNEL_ACCESS_TOKEN is not set (env or .env): LINE itself was not asked. Run this in Cloud Shell for the full check.');
  process.exit(0);
}
for (const s of cards) {
  const r = await fetch('https://api.line.me/v2/bot/message/validate/reply', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [s.message] }),
  });
  if (r.ok) { console.log(`   ✓ ${s.title}`); continue; }
  bad++;
  console.log(`   ✗ ${s.title}: ${r.status} ${await r.text()}`);
}
if (bad) { console.error(`${bad} card(s) rejected by LINE`); process.exit(1); }
console.log('   all cards valid (LINE agrees)');
