// Ask about a project: the link is the first thing a stranger controls, so it is validated strictly.
// Only https://github.com/<owner>/<repo> (optionally .git or /tree/<branch>) is accepted. Everything else is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRepoLink } from '../../supervisor/services/repo-link.js';

const bad = (input) => {
  try {
    parseRepoLink(input);
  } catch (err) {
    return err;
  }
  assert.fail(`accepted: ${JSON.stringify(String(input).slice(0, 80))}`);
};

test('valid links: plain, .git, trailing slash, /tree/<branch>', () => {
  assert.deepEqual(parseRepoLink('https://github.com/octocat/Hello-World'), { owner: 'octocat', repo: 'Hello-World', branch: null, url: 'https://github.com/octocat/Hello-World', name: 'octocat/Hello-World' });
  assert.equal(parseRepoLink('https://github.com/octocat/Hello-World.git').repo, 'Hello-World');
  assert.equal(parseRepoLink('https://github.com/octocat/Hello-World/').repo, 'Hello-World');
  assert.equal(parseRepoLink('https://github.com/octocat/Hello-World/tree/main').branch, 'main');
  assert.equal(parseRepoLink('https://github.com/octocat/Hello-World/tree/feature/login-page_2').branch, 'feature/login-page_2');
  assert.equal(parseRepoLink('https://github.com/a/b.c_d-e').repo, 'b.c_d-e');
  assert.equal(parseRepoLink('https://github.com/a1/b').owner, 'a1');
  assert.equal(parseRepoLink('  https://github.com/octocat/Hello-World\n').name, 'octocat/Hello-World', 'only the ends are trimmed (a pasted newline)');
});

test('the canonical url never contains anything but host, owner and repo', () => {
  const l = parseRepoLink('https://github.com/octocat/Hello-World.git/tree/dev');
  assert.equal(l.url, 'https://github.com/octocat/Hello-World');
  assert.equal(l.branch, 'dev');
});

const REJECTED = {
  'http (not https)': 'http://github.com/a/b',
  ssh: 'ssh://git@github.com/a/b',
  'scp-style ssh': 'git@github.com:a/b.git',
  'git protocol': 'git://github.com/a/b',
  file: 'file:///C:/secret',
  'file on unix': 'file:///etc/passwd',
  'another host': 'https://gitlab.com/a/b',
  'look-alike host': 'https://github.com.evil.example/a/b',
  'host in the path': 'https://evil.example/github.com/a/b',
  'subdomain': 'https://gist.github.com/a/b',
  'www': 'https://www.github.com/a/b',
  'upper-case host': 'https://GITHUB.com/a/b',
  'a port': 'https://github.com:444/a/b',
  'user and password': 'https://user:secret@github.com/a/b',
  'user only': 'https://user@github.com/a/b',
  'token as user': 'https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/a/b',
  'query string': 'https://github.com/a/b?x=1',
  'empty query string': 'https://github.com/a/b?',
  fragment: 'https://github.com/a/b#readme',
  'dot dot in the repo': 'https://github.com/a/..',
  'dot dot in the middle': 'https://github.com/a/b/../c',
  'dot dot in the branch': 'https://github.com/a/b/tree/x/../y',
  'encoded dot dot': 'https://github.com/a/%2e%2e',
  'percent sign': 'https://github.com/a/b%2fc',
  'a space inside': 'https://github.com/a/b c',
  'a newline inside': 'https://github.com/a/b\nhttps://evil.example',
  'a tab inside': 'https://github.com/a/b\tc',
  'a NUL': 'https://github.com/a/b\u0000',
  'a control character': 'https://github.com/a/b\u0007',
  'a backslash': 'https://github.com/a\\b',
  'unicode owner': 'https://github.com/\u0430/b',
  'unicode repo': 'https://github.com/a/\u0431',
  'no repo': 'https://github.com/a',
  'no owner': 'https://github.com/',
  'only the host': 'https://github.com',
  'empty segment': 'https://github.com//a/b',
  'a file page': 'https://github.com/a/b/blob/main/x.js',
  'an issues page': 'https://github.com/a/b/issues',
  'a pull page': 'https://github.com/a/b/pull/1',
  'archive link': 'https://github.com/a/b/archive/main.zip',
  'empty tree': 'https://github.com/a/b/tree/',
  'tree with a space': 'https://github.com/a/b/tree/a b',
  'branch starting with a dash': 'https://github.com/a/b/tree/-x',
  'branch with a double slash': 'https://github.com/a/b/tree/a//b',
  'branch ending in .lock': 'https://github.com/a/b/tree/x.lock',
  'owner starting with a hyphen': 'https://github.com/-a/b',
  'owner ending with a hyphen': 'https://github.com/a-/b',
  'owner with two hyphens in a row': 'https://github.com/a--b/c',
  'owner with an underscore': 'https://github.com/a_b/c',
  'owner too long (40)': `https://github.com/${'a'.repeat(40)}/b`,
  'repo too long (101)': `https://github.com/a/${'b'.repeat(101)}`,
  'repo is a single dot': 'https://github.com/a/.',
  'repo is only .git': 'https://github.com/a/.git',
  'over-long input': `https://github.com/a/${'b'.repeat(400)}`,
  'branch too long': `https://github.com/a/b/tree/${'x'.repeat(200)}`,
  empty: '',
  spaces: '   ',
  'not a link': 'octocat/Hello-World',
  'javascript': 'javascript:alert(1)',
  'protocol-relative': '//github.com/a/b',
};

for (const [name, input] of Object.entries(REJECTED)) {
  test(`rejects: ${name}`, () => {
    const err = bad(input);
    assert.equal(err.code, 'invalid_link');
    assert.equal(err.httpStatus, 400);
    assert.match(err.message, /public GitHub repository/);
    assert.ok(!err.message.includes('secret') && !err.message.includes('ghp_'), 'the message never echoes what was typed');
  });
}

test('rejects anything that is not text', () => {
  for (const v of [undefined, null, 5, {}, [], ['https://github.com/a/b'], true]) assert.equal(bad(v).code, 'invalid_link');
});
