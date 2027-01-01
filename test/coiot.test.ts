// Modified by d3linma in 2027 from the original by Jose Mocito. See CHANGELOG.md.
import { describe, expect, it } from 'vitest';
import { parseCoIoTDevid, parseCoIoTValues } from '../src/discovery/coiot.js';
import { coapPacket, statusPacket } from './helpers/coap.js';

describe('parseCoIoTDevid', () => {
  it('extracts option 3332 (global_devid) from a valid CoAP packet', () => {
    const value = Buffer.from('SHSW-1#AABBCCDDEEFF#2', 'utf8');
    const packet = coapPacket([{ number: 3332, value }]);
    expect(parseCoIoTDevid(packet)).toBe('SHSW-1#AABBCCDDEEFF#2');
  });

  it('walks past earlier options to reach 3332', () => {
    const packet = coapPacket([
      { number: 11, value: Buffer.from('cit') },
      { number: 11, value: Buffer.from('s') },
      { number: 3332, value: Buffer.from('SHPLG-S#112233445566#2') },
    ]);
    expect(parseCoIoTDevid(packet)).toBe('SHPLG-S#112233445566#2');
  });

  it('returns undefined when the global_devid option is absent', () => {
    const packet = coapPacket([{ number: 11, value: Buffer.from('cit') }]);
    expect(parseCoIoTDevid(packet)).toBeUndefined();
  });

  it('returns undefined for malformed (too-short) input', () => {
    expect(parseCoIoTDevid(Buffer.from([0x50]))).toBeUndefined();
    expect(parseCoIoTDevid(Buffer.alloc(0))).toBeUndefined();
  });

  it('rejects non-CoAP-v1 packets', () => {
    const bad = Buffer.from([0x90, 0x02, 0x00, 0x00]); // version=2
    expect(parseCoIoTDevid(bad)).toBeUndefined();
  });
});

describe('parseCoIoTValues', () => {
  it('reads sensor values by id', () => {
    expect([...parseCoIoTValues(statusPacket('SHHT-1', 'AABBCC', { 3101: 21.5, 3103: 45 }))]).toEqual([[3101, 21.5], [3103, 45]]);
  });

  it('ignores missing, malformed, and non-status payloads', () => {
    const id = [{ number: 3332, value: Buffer.from('SHHT-1#AABBCC#2') }];
    for (const payload of [undefined, '{', 'null', '{"G":5}', '{"G":[1,["a"]]}']) {
      expect(parseCoIoTValues(coapPacket(id, payload === undefined ? undefined : Buffer.from(payload))).size).toBe(0);
    }
  });
});
