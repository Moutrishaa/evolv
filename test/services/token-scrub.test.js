// Ask about a project, Phase 2: the token must be a fine-grained one, and it is scrubbed from every text that could leave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateToken, scrubSecrets, TOKEN_PLACEHOLDER } from '../../supervisor/services/token-scrub.js';

const TOKEN = 'github_pat_11ABCDEF0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789abcdefgh';

const refused = (input) => {
  try {
    validateToken(input);
  } catch (err) {
    return err;
  }
  assert.fail(`accepted: ${JSON.stringify(String(input).slice(0, 40))}`);
};

test('a fine-grained token is accepted (and trimmed at the ends)', () => {
  assert.equal(validateToken(TOKEN), TOKEN);
  assert.equal(validateToken(`  ${TOKEN}\n`), TOKEN);
});

test('refused: classic tokens (they can write), other token kinds, junk, whitespace inside, over-long, not text', () => {
  const cases = {
    'classic ghp_': 'ghp_' + 'a'.repeat(36),
    'oauth gho_': 'gho_' + 'a'.repeat(36),
    'app ghs_': 'ghs_' + 'a'.repeat(36),
    'user ghu_': 'ghu_' + 'a'.repeat(36),
    'refresh ghr_': 'ghr_' + 'a'.repeat(36),
    'too short': 'github_pat_abc',
    'wrong prefix': 'xgithub_pat_' + 'a'.repeat(40),
    'a space inside': 'github_pat_' + 'a'.repeat(20) + ' ' + 'b'.repeat(20),
    'a newline inside': 'github_pat_' + 'a'.repeat(20) + '\n' + 'b'.repeat(20),
    'a control character': 'github_pat_' + 'a'.repeat(30) + '\u0007',
    'punctuation': 'github_pat_' + 'a'.repeat(30) + '-/+=',
    'unicode': 'github_pat_' + 'a'.repeat(30) + 'é',
    'over-long': 'github_pat_' + 'a'.repeat(400),
    'a header pasted in': 'Authorization: Bearer ' + TOKEN,
    'a url with the token': 'https://x-access-token:' + TOKEN + '@github.com/a/b',
    empty: '',
    spaces: '   ',
  };
  for (const [name, input] of Object.entries(cases)) {
    const err = refused(input);
    assert.equal(err.code, 'invalid_token', name);
    assert.equal(err.httpStatus, 400, name);
    assert.ok(!err.message.includes(String(input).trim()) || String(input).trim() === '', `${name}: the message never echoes what was typed`);
    assert.ok(!/ghp_a|github_pat_[A-Za-z0-9]{8}/.test(err.message), name);
  }
  for (const v of [undefined, null, 5, {}, [], [TOKEN], true]) assert.equal(refused(v).code, 'invalid_token');
});

test('a classic token gets a specific explanation', () => {
  assert.match(refused('ghp_' + 'a'.repeat(36)).message, /classic/i);
  assert.match(refused('ghp_' + 'a'.repeat(36)).message, /fine-grained/i);
});

test('scrubSecrets removes the token, its base64 forms, and anything shaped like a GitHub token', () => {
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  const plain = Buffer.from(TOKEN).toString('base64');
  const text = [
    `fatal: Authentication failed for 'https://x-access-token:${TOKEN}@github.com/a/b/'`,
    `Authorization: Basic ${basic}`,
    `header ${plain}`,
    `another ${'ghp_' + 'Z'.repeat(36)} and github_pat_ZZZZZZZZZZZZZZZZZZZZZZZZZZZ`,
    `url-encoded ${encodeURIComponent(TOKEN)}`,
  ].join('\n');
  const out = scrubSecrets(text, [TOKEN]);
  for (const bad of [TOKEN, basic, plain, 'ghp_ZZZ', 'github_pat_ZZZ']) assert.ok(!out.includes(bad), `still contains ${bad.slice(0, 16)}`);
  assert.ok(out.includes(TOKEN_PLACEHOLDER));
  assert.match(out, /Authentication failed/, 'the rest of the text is kept');
});

test('scrubSecrets handles odd input without throwing, and ignores empty secrets', () => {
  assert.equal(scrubSecrets('nothing here', [TOKEN]), 'nothing here');
  assert.equal(scrubSecrets('abc', ['', undefined, null]), 'abc');
  assert.equal(scrubSecrets(undefined, [TOKEN]), '');
  assert.equal(scrubSecrets(42, [TOKEN]), '42');
  assert.equal(scrubSecrets(`a${TOKEN}b${TOKEN}c`, [TOKEN, TOKEN]), `a${TOKEN_PLACEHOLDER}b${TOKEN_PLACEHOLDER}c`);
});
