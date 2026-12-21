const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

/** A fresh 22-character Base58 xid, the same derivation the server uses: mint ids up front for sync and stack. */
export function newXid() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const digits = [0]
  for (const b of bytes) {
    let carry = b
    for (let i = 0; i < digits.length; i++) {
      const x = digits[i] * 256 + carry
      digits[i] = x % 58
      carry = Math.floor(x / 58)
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = Math.floor(carry / 58)
    }
  }
  const s = digits.reverse().map((d) => BASE58[d]).join('')
  return '1'.repeat(Math.max(0, 22 - s.length)) + s
}

// getRandomValues, not randomUUID: browsers offer randomUUID only on HTTPS or localhost
const hex = (bytes) => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')

/** A fresh id for one event stream; the engine keeps each stream's subscription set apart. */
export const newStreamId = () => hex(16)

/** A fresh X-Request-Id: 16 hex characters. */
export const newRequestId = () => hex(8)
