// Opt-in live check against your real Chrome: `npm run test:live`.
// For each Chrome profile it opens a background about:blank tab through
// createTargetInContext (Target.createTarget, else window.open from the profile's own tab), asserts it landed in the requested browserContextId, then closes it.
import { getTargets, createTargetInContext, closeTarget, listContexts, closeBrowserConnection } from '../profiles.mjs';

if (process.env.CHROME_MCP_TARGETS_FILE) {
  console.log('SKIP: CHROME_MCP_TARGETS_FILE is set (fixture mode); unset it to test a real Chrome.');
  process.exit(0);
}

let targets;
try {
  targets = await getTargets();
} catch (err) {
  console.log(`SKIP: Chrome remote debugging is unavailable (${err.message})`);
  process.exit(0);
}

const contexts = listContexts(targets);
console.log(`Found ${contexts.length} Chrome profile(s).`);
let failed = 0;
for (const c of contexts) {
  const label = `${c.id} (${c.emails.join(', ') || 'no e-mail seen'})`;
  let targetId;
  try {
    targetId = await createTargetInContext(c.id);
    const created = (await getTargets({ fresh: true })).find((t) => t.targetId === targetId);
    if (created?.browserContextId === c.id) console.log(`PASS ${label}: tab opened in the requested profile`);
    else { failed++; console.log(`FAIL ${label}: tab landed in ${created?.browserContextId ?? 'unknown'}`); }
  } catch (err) {
    failed++;
    console.log(`FAIL ${label}: ${err.message}`);
  } finally {
    if (targetId) await closeTarget(targetId).catch((e) => console.log(`WARN could not close ${targetId}: ${e.message}`));
  }
}
closeBrowserConnection();
process.exit(failed ? 1 : 0);
