import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  businessAgentSkillPolicy,
  businessHermesProfile,
  guestHermesProfile,
  operatorHermesProfile,
} from '../../backend/config/business-agents';

const first = businessHermesProfile('synthetic-business-one');
const second = businessHermesProfile('synthetic-business-two');
const profiles = [first, second, guestHermesProfile, operatorHermesProfile];
assert.deepEqual(businessHermesProfile('synthetic-business-one'), first);
assert.equal(new Set(profiles.map((profile) => profile.name)).size, profiles.length);
assert.throws(() => businessHermesProfile('../another-business'), TypeError);
assert.deepEqual(guestHermesProfile.skillIds, businessAgentSkillPolicy.guest);
assert.deepEqual(first.skillIds, businessAgentSkillPolicy.owner);
assert.deepEqual(operatorHermesProfile.skillIds, businessAgentSkillPolicy.operator);
assert(operatorHermesProfile.skillIds.every((id) => !first.skillIds.includes(id)));
assert(businessAgentSkillPolicy.customer.every((id) => first.skillIds.includes(id)));

const skillIds = new Set([
  ...first.skillIds,
  ...guestHermesProfile.skillIds,
  ...operatorHermesProfile.skillIds,
]);
const skillPath = (id: string) => new URL(`./skills/${id}/SKILL.md`, import.meta.url);
for (const skillId of skillIds) {
  const path = skillPath(skillId);
  const contents = await Bun.file(path).text();
  const frontmatter = contents.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];
  assert(frontmatter?.split(/\r?\n/).includes(`name: ${skillId}`), `Skill name mismatch in ${path.pathname}`);
  assert(/^description: \S/m.test(frontmatter), `Missing description in ${path.pathname}`);
}

console.log(`Verified four profile blueprints and ${skillIds.size} Hermes skill definitions.`);

if (process.argv.includes('--hermes')) {
  const tempRoot = await realpath(tmpdir());
  const scratch = await mkdtemp(join(tempRoot, 'chintu-hermes-'));
  const runtimeEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|appdata|localappdata)$/i.test(name),
    ),
  );
  try {
    for (const profile of profiles) {
      const profilePath = join(scratch, profile.name);
      for (const skillId of profile.skillIds) {
        const skillDirectory = join(profilePath, 'skills', skillId);
        await mkdir(skillDirectory, { recursive: true });
        await copyFile(skillPath(skillId), join(skillDirectory, 'SKILL.md'));
      }
      await copyFile(new URL('./SOUL.md', import.meta.url), join(profilePath, 'SOUL.md'));
      await writeFile(join(profilePath, 'config.yaml'), 'skills:\n  external_dirs: []\n');
      const listing = Bun.spawnSync(['hermes', 'skills', 'list', '--source', 'local', '--enabled-only'], {
        cwd: profilePath,
        env: { ...runtimeEnvironment, HERMES_HOME: profilePath, COLUMNS: '200' },
      });
      assert.equal(listing.exitCode, 0, 'Hermes CLI could not list the synthetic profile skills');
      const stdout = listing.stdout.toString();
      const discovered = Array.from(skillIds).filter((skillId) => stdout.includes(skillId));
      assert.deepEqual(
        discovered.sort(),
        [...profile.skillIds].sort(),
        `Unexpected skills for ${profile.kind}`,
      );
      console.log(`Hermes loaded ${discovered.length} Chintu skills for ${profile.kind}.`);
    }
  } finally {
    assert.equal(dirname(await realpath(scratch)), tempRoot);
    await rm(scratch, { recursive: true, force: true });
  }
}
