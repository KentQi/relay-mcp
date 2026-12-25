import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const WINDOWS_PIPE_AUTH_DOMAIN = 'relay-collab-windows-pipe-server-auth-v1\0';
const NONCE_RE = /^[a-f0-9]{64}$/;
const PROOF_RE = /^[a-f0-9]{64}$/;

export const createWindowsPipeChallenge = () => randomBytes(32).toString('hex');

export const isWindowsPipeChallenge = (value) => (
  typeof value === 'string' && NONCE_RE.test(value)
);

export const windowsPipeServerProof = (token, nonce) => createHmac(
  'sha256',
  Buffer.from(String(token), 'utf8'),
)
  .update(WINDOWS_PIPE_AUTH_DOMAIN)
  .update(String(nonce))
  .digest('hex');

export const verifyWindowsPipeServerProof = (token, nonce, proof) => {
  if (
    typeof token !== 'string'
    || token === ''
    || !isWindowsPipeChallenge(nonce)
    || typeof proof !== 'string'
    || !PROOF_RE.test(proof)
  ) {
    return false;
  }
  const expected = Buffer.from(windowsPipeServerProof(token, nonce), 'hex');
  const actual = Buffer.from(proof, 'hex');
  return actual.length === expected.length && timingSafeEqual(expected, actual);
};
