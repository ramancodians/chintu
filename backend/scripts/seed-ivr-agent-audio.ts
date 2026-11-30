/**
 * Pre-generate the IVR Agent's fixed keypad fragments ("1 dabayen.", "Dobara sunne ke liye 0 dabayen.",
 * "Galat button, dobara try karein.", "Dhanyavaad.", "Haan ke liye", ...) once, in the live line's voice.
 * Content-addressed: re-running costs nothing for clips that already exist.
 *
 *   cd backend && bun scripts/seed-ivr-agent-audio.ts            # needs OPENROUTER_API_KEY
 *   cd backend && bun scripts/seed-ivr-agent-audio.ts --dry-run  # list fragments only
 */
import 'dotenv/config';
import { allFixedFragments, createClipAudio } from '../modules/ivr-agent';
import { resolveMcpConfig } from '../modules/mcp/config';

const fragments = allFixedFragments();
if (process.argv.includes('--dry-run')) {
  for (const text of fragments) console.log(text);
  console.log(`${fragments.length} fixed fragments`);
  process.exit(0);
}
const audio = createClipAudio({ publicBaseUrl: resolveMcpConfig().baseUrl });
let created = 0;
for (const text of fragments) {
  const { id, reused } = await audio.ensure(text);
  if (!reused) created++;
  console.log(`${reused ? 'reused ' : 'created'} ${id}  ${text}`);
}
console.log(`done: ${created} created, ${fragments.length - created} reused`);
