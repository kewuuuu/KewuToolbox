const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function getReleasePlan(version, tags, requestedPrerelease = false) {
  const parsed = VERSION.exec(version || '');
  if (!parsed) throw new Error('Use a valid version such as 2.5.0 or 2.5.0-rc.1.');
  const isPrerelease = Boolean(parsed[4]);
  if (requestedPrerelease && !isPrerelease) throw new Error('Prereleases require a distinct package version, e.g. 2.5.0-rc.1.');
  const tag = `v${version}`;
  if (tags.includes(tag)) return { tag, isPrerelease, shouldPublish: false, reason: 'Tag already exists; published versions are immutable.' };
  const candidate = parsed.slice(1, 4).map(Number);
  for (const existing of tags) {
    const stable = STABLE.exec(existing.replace(/^v/, ''));
    if (!stable) continue;
    const parts = stable.slice(1).map(Number);
    const comparison = candidate[0] - parts[0] || candidate[1] - parts[1] || candidate[2] - parts[2];
    if (comparison <= 0) return { tag, isPrerelease, shouldPublish: false, reason: 'Bump package.json beyond the latest stable version before publishing.' };
  }
  return { tag, isPrerelease, shouldPublish: true, reason: 'New version; stage all assets in a draft before publication.' };
}
module.exports = { getReleasePlan };

if (require.main === module) {
  const { execFileSync } = require('node:child_process');
  const { version } = require('../package.json');
  const tags = execFileSync('git', ['tag', '--list'], { encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean);
  console.log(JSON.stringify(getReleasePlan(version, tags, process.env.REQUESTED_PRERELEASE === 'true')));
}
