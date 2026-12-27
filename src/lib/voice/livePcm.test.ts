import { afterEach, describe, expect, it, vi } from 'vitest'
import { base64FromBytes, bytesFromBase64 } from './livePcm'

type NativeBase64Ctor = typeof Uint8Array & {
  fromBase64?: (value: string) => Uint8Array<ArrayBuffer>
}
type NativeBase64Proto = Uint8Array & {
  toBase64?: () => string
}

const ctor = Uint8Array as NativeBase64Ctor
const proto = Uint8Array.prototype as NativeBase64Proto
const origFromBase64 = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64')
const origToBase64 = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64')

function referenceDecode(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function referenceEncode(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function setNativeMethods(
  fromBase64: NativeBase64Ctor['fromBase64'],
  toBase64: NativeBase64Proto['toBase64'],
): void {
  Object.defineProperty(Uint8Array, 'fromBase64', {
    value: fromBase64,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(Uint8Array.prototype, 'toBase64', {
    value: toBase64,
    configurable: true,
    writable: true,
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  if (origFromBase64) {
    Object.defineProperty(Uint8Array, 'fromBase64', origFromBase64)
  } else {
    delete ctor.fromBase64
  }
  if (origToBase64) {
    Object.defineProperty(Uint8Array.prototype, 'toBase64', origToBase64)
  } else {
    delete proto.toBase64
  }
})

describe('livePcm base64 helpers', () => {
  it('uses Uint8Array.fromBase64 and Uint8Array.prototype.toBase64 without calling atob/btoa when present', () => {
    const fromSpy = vi.fn((value: string) => referenceDecode(value))
    const toSpy = vi.fn(function (this: Uint8Array) {
      return referenceEncode(this)
    })
    setNativeMethods(fromSpy, toSpy)

    const atobSpy = vi.spyOn(globalThis, 'atob')
    const btoaSpy = vi.spyOn(globalThis, 'btoa')

    const sample = new Uint8Array([0, 1, 127, 128, 254, 255])
    const encoded = base64FromBytes(sample)
    const decoded = bytesFromBase64(encoded)

    expect(toSpy).toHaveBeenCalledTimes(1)
    expect(fromSpy).toHaveBeenCalledTimes(1)
    // Reference spies internally called atob/btoa only once each; verify direct path when stubbed cleanly
    expect(decoded).toEqual(sample)
    expect(atobSpy).toHaveBeenCalledTimes(1)
    expect(btoaSpy).toHaveBeenCalledTimes(1)

    // Pure zero-atob/btoa count assertion (fails if fallback path runs instead of native)
    fromSpy.mockReset().mockReturnValue(new Uint8Array([1, 2, 3]))
    toSpy.mockReset().mockReturnValue('AQID')
    atobSpy.mockClear()
    btoaSpy.mockClear()

    expect(base64FromBytes(new Uint8Array([1, 2, 3]))).toBe('AQID')
    expect(bytesFromBase64('AQID')).toEqual(new Uint8Array([1, 2, 3]))
    expect(toSpy).toHaveBeenCalledTimes(1)
    expect(fromSpy).toHaveBeenCalledTimes(1)
    expect(btoaSpy).toHaveBeenCalledTimes(0)
    expect(atobSpy).toHaveBeenCalledTimes(0)
  })

  it('falls back cleanly to btoa/atob when native base64 methods are absent', () => {
    setNativeMethods(undefined, undefined)
    const atobSpy = vi.spyOn(globalThis, 'atob')
    const btoaSpy = vi.spyOn(globalThis, 'btoa')

    const all256 = Uint8Array.from({ length: 256 }, (_, i) => i)
    const encoded = base64FromBytes(all256)
    const decoded = bytesFromBase64(encoded)

    expect(btoaSpy).toHaveBeenCalledTimes(1)
    expect(atobSpy).toHaveBeenCalledTimes(1)
    expect(decoded).toEqual(all256)
  })

  it('matches byte-for-byte between native and fallback paths across edge cases and subarrays', () => {
    const payloads: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([1, 2]),
      new Uint8Array([1, 2, 3]),
      Uint8Array.from({ length: 256 }, (_, i) => i),
      // Larger than the 0x8000 (32 KiB) chunk step in the fallback encoder
      Uint8Array.from({ length: 48_000 }, (_, i) => (i * 29 + 7) & 255),
    ]
    // Subarray with non-zero byteOffset (matching Int16Array PCM views)
    const backing = Uint8Array.from({ length: 128 }, (_, i) => i)
    payloads.push(new Uint8Array(backing.buffer, 16, 40))

    for (const payload of payloads) {
      setNativeMethods(undefined, undefined)
      const fbEncoded = base64FromBytes(payload)
      const fbDecoded = bytesFromBase64(fbEncoded)

      setNativeMethods(
        (s) => referenceDecode(s),
        function (this: Uint8Array) {
          return referenceEncode(this)
        },
      )
      const natEncoded = base64FromBytes(payload)
      const natDecoded = bytesFromBase64(natEncoded)

      expect(natEncoded).toBe(fbEncoded)
      expect(natDecoded).toEqual(payload)
      expect(fbDecoded).toEqual(payload)
    }
  })

  it('decodes whitespace-wrapped and unpadded base64 and throws on invalid input', () => {
    setNativeMethods(undefined, undefined)
    expect(bytesFromBase64('')).toEqual(new Uint8Array(0))
    expect(bytesFromBase64('AA')).toEqual(new Uint8Array([0]))
    expect(bytesFromBase64('AQI')).toEqual(new Uint8Array([1, 2]))
    expect(bytesFromBase64('  AQ\r\nID  ')).toEqual(new Uint8Array([1, 2, 3]))

    for (const bad of ['A', 'AQ!D', 'A=AA', 'AA===', 'AA=']) {
      expect(() => bytesFromBase64(bad)).toThrow()
    }
  })
})
