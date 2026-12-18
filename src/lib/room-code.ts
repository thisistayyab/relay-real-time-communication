import { ROOM_CODE_PATTERN } from '../types.ts'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const UNBIASED_LIMIT = 256 - (256 % ALPHABET.length)

export function generateRoomCode(): string {
  let code = ''
  while (code.length < 6) {
    const bytes = new Uint8Array(1)
    crypto.getRandomValues(bytes)
    const value = bytes[0]
    if (value < UNBIASED_LIMIT) {
      code += ALPHABET[value % ALPHABET.length]
    }
  }
  return code
}

export function normalizeRoomCode(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_PATTERN.test(code)
}

export function generateFileId(): string {
  return crypto.randomUUID()
}
