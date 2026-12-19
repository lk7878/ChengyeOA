import assert from 'node:assert/strict';
import test from 'node:test';
import * as bcrypt from 'bcryptjs';
import {
  normalizeUsername,
  validatePassword,
  validateTemporaryPassword,
  validateUsername,
} from '../../app/domain/security/password-policy';
import { BcryptPasswordHasher } from '../../app/domain/security/password-hasher';

test('normalizes and validates the bootstrap username', () => {
  assert.equal(normalizeUsername('  Root.Admin  '), 'root.admin');
  assert.doesNotThrow(() => validateUsername('root.admin'));
  assert.throws(() => validateUsername('\u4e2d\u6587\u7ba1\u7406\u5458'), /USERNAME_INVALID/);
  assert.throws(() => validateUsername('ab'), /USERNAME_INVALID/);
  assert.throws(() => validateUsername('root admin'), /USERNAME_INVALID/);
});

test('temporary passwords have a six-character minimum and all new passwords reject weak values', () => {
  const username = 'sample.staff';
  assert.doesNotThrow(() => validateTemporaryPassword('Q7m4z2', username));
  for (const password of ['Q7m4z', '123456', '111111', 'password123', 'Password123!', '1234567890', 'ChengyeOA123',
    'Sample.Staff', 'Ｓample.staff', ' zHSAY5!8a3', 'zHSAY5!8a3 ', 'zHSA\nY5!8a3', 'x'.repeat(12)]) {
    assert.throws(() => validateTemporaryPassword(password, username), /PASSWORD_INVALID/);
    assert.throws(() => validatePassword(password, username), /PASSWORD_INVALID/);
  }
});

test('formal password minimum is ten for staff and twelve for administrators', () => {
  assert.throws(() => validatePassword('River.824', 'staff'), /PASSWORD_INVALID/);
  assert.doesNotThrow(() => validatePassword('River.824x', 'staff'));
  assert.throws(() => validatePassword('River.824xA', 'admin', true), /PASSWORD_INVALID/);
  assert.doesNotThrow(() => validatePassword('River.824xAB', 'admin', true));
});

test('both password types enforce the upper bound', () => {
  for (const validate of [validateTemporaryPassword, validatePassword]) {
    assert.doesNotThrow(() => validate('A' + 'b'.repeat(127), 'staff'));
    assert.throws(() => validate('A' + 'b'.repeat(128), 'staff'), /PASSWORD_INVALID/);
  }
});

test('hashes and compares passwords through the shared hasher', async () => {
  const hasher = new BcryptPasswordHasher(4);
  const hash = await hasher.hash('Correct-Horse-92');

  assert.notEqual(hash, 'Correct-Horse-92');
  assert.equal(await hasher.compare('Correct-Horse-92', hash), true);
  assert.equal(await hasher.compare('Wrong-Horse-92', hash), false);
});

test('uses the versioned SHA-256 bcrypt format and distinguishes suffixes after 72 bytes', async () => {
  const hasher = new BcryptPasswordHasher(4);
  const sharedPrefix = 'A'.repeat(72);
  const first = `${sharedPrefix}1!suffix-one`;
  const second = `${sharedPrefix}1!suffix-two`;

  const hash = await hasher.hash(first);

  assert.match(hash, /^chengye\$bcrypt-sha256\$v1\$\$2[aby]\$/);
  assert.equal(await hasher.compare(first, hash), true);
  assert.equal(await hasher.compare(second, hash), false);
});

test('hashes the full UTF-8 content of a 128-character multibyte password', async () => {
  const hasher = new BcryptPasswordHasher(4);
  const password = `${'瀵'.repeat(124)}Aa1!`;
  const differentSuffix = `${'瀵'.repeat(124)}Aa2!`;

  assert.equal(Array.from(password).length, 128);
  const hash = await hasher.hash(password);
  assert.equal(await hasher.compare(password, hash), true);
  assert.equal(await hasher.compare(differentSuffix, hash), false);
});

test('continues to verify legacy raw bcrypt hashes', async () => {
  const hasher = new BcryptPasswordHasher(4);
  const legacyHash = await bcrypt.hash('Legacy-Horse-92!', 4);

  assert.equal(await hasher.compare('Legacy-Horse-92!', legacyHash), true);
  assert.equal(await hasher.compare('Wrong-Horse-92!', legacyHash), false);
});

test('fails closed for malformed and unknown version-marked hashes', async () => {
  const hasher = new BcryptPasswordHasher(4);

  for (const stored of [
    'chengye$bcrypt-sha256$v1$not-a-bcrypt-hash',
    'chengye$bcrypt-sha256$v2$$2a$04$invalid',
    'chengye$unknown$v1$$2a$04$invalid',
  ]) {
    assert.equal(await hasher.compare('Correct-Horse-92', stored), false);
  }
});
