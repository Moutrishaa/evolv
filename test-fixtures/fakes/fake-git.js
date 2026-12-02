// A stand-in for the git program, used only through the test-only `source.git` seam.
//   node fake-git.js <record file> <mode> <the git arguments...>
// It records exactly what it was started with (arguments AND environment), then either runs the real git with the same
// arguments ("pass") or fails the way GitHub does for a bad token ("fail-auth"), printing the token on purpose so a test
// can prove the supervisor never shows git's own text.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const [record, mode, ...args] = process.argv.slice(2);
fs.appendFileSync(record, JSON.stringify({ mode, argv: args, env: process.env }) + '\n');

if (mode === 'fail-auth') {
  const header = process.env.GIT_CONFIG_VALUE_0 ?? '';
  const basic = header.replace(/^Authorization: Basic /, '');
  const decoded = basic ? Buffer.from(basic, 'base64').toString('utf8') : '';
  const token = decoded.split(':')[1] ?? '';
  process.stderr.write(`remote: Invalid username or token. Password authentication is not supported.\nfatal: Authentication failed for 'https://x-access-token:${token}@github.com/o/r/' (header ${basic})\n`);
  process.exit(128);
}
if (mode === 'fail-leak') {
  const header = process.env.GIT_CONFIG_VALUE_0 ?? '';
  process.stderr.write(`something odd happened with ${header} and https://x-access-token:${Buffer.from(header.replace(/^Authorization: Basic /, ''), 'base64').toString('utf8').split(':')[1]}@github.com/\n`);
  process.exit(1);
}
const r = spawnSync('git', args, { stdio: 'inherit', env: process.env });
process.exit(r.status ?? 1);
