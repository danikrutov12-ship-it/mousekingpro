// Ключи синхронизации. Ключ данных K (случайный) лежит на сервере только запертым:
// открытым ключом человека (его закрытый ключ заперт паролем) и, у друзей, открытым ключом владельца сервера.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const unb64 = (s: string) => Buffer.from(s, 'base64url')

function gcm(k: Buffer, data: Buffer): Buffer {
  const n = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', k, n)
  return Buffer.concat([n, c.update(data), c.final(), c.getAuthTag()])
}
function ungcm(k: Buffer, b: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', k, b.subarray(0, 12))
  d.setAuthTag(b.subarray(b.length - 16))
  return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()])
}

export interface KeyPair { pub: string; priv: string }
export function keyPair(): KeyPair {
  const { privateKey } = generateKeyPairSync('x25519')
  const j = privateKey.export({ format: 'jwk' })
  return { pub: j.x!, priv: j.d! }
}

const shared = (priv: string, pub: string, other: string) => diffieHellman({
  privateKey: createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: priv, x: pub }, format: 'jwk' }),
  publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: other }, format: 'jwk' }),
})
const sealKey = (secret: Buffer, from: string, to: string) => Buffer.from(hkdfSync('sha256', secret, from + to, 'mkp-seal', 32))

/** Запереть так, чтобы открыл только владелец закрытого ключа к pub. */
export function sealTo(pub: string, data: Buffer): string {
  const e = keyPair()
  return `${e.pub}.${b64(gcm(sealKey(shared(e.priv, e.pub, pub), e.pub, pub), data))}`
}
export function openSealed(kp: KeyPair, box: string): Buffer {
  const [from, body] = box.split('.')
  try {
    return ungcm(sealKey(shared(kp.priv, kp.pub, from), from, kp.pub), unb64(body))
  } catch {
    throw new Error('Ключ синхронизации не открылся')
  }
}

/** Закрытый ключ — под ключом из пароля (account.derive().enc). */
export const lockPriv = (enc: Buffer, priv: string) => b64(gcm(enc, Buffer.from(priv, 'utf-8')))
export function unlockPriv(enc: Buffer, box: string): string {
  try {
    return ungcm(enc, unb64(box)).toString('utf-8')
  } catch {
    throw new Error('Пароль не подходит к ключам синхронизации')
  }
}
