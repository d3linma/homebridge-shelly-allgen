// Builds a minimal CoAP NON POST with the given options. Options must be
// supplied in ascending number order, matching the encoded delta sequence.
export function coapPacket(options: Array<{ number: number; value: Buffer }>, payload?: Buffer): Buffer {
  const header = Buffer.from([0x50, 0x02, 0x00, 0x00]); // ver=1 NON tkl=0, POST, msgId=0
  const parts: Buffer[] = [header];
  let prev = 0;
  for (const opt of options) {
    const delta = opt.number - prev;
    prev = opt.number;
    const length = opt.value.length;
    const encode = (raw: number): { nibble: number; ext: Buffer } => {
      if (raw < 13) return { nibble: raw, ext: Buffer.alloc(0) };
      if (raw < 269) return { nibble: 13, ext: Buffer.from([raw - 13]) };
      const ext = Buffer.alloc(2); ext.writeUInt16BE(raw - 269, 0);
      return { nibble: 14, ext };
    };
    const d = encode(delta);
    const l = encode(length);
    parts.push(Buffer.from([(d.nibble << 4) | l.nibble]), d.ext, l.ext, opt.value);
  }
  if (payload && payload.length > 0) {
    parts.push(Buffer.from([0xff]), payload);
  }
  return Buffer.concat(parts);
}

/** A CoIoT status packet as a Gen1 device sends it: `MODEL#ID#2` plus `{"G":[[0, sensorId, value], …]}`. */
export function statusPacket(model: string, id: string, readings: Record<number, unknown>): Buffer {
  const payload = { G: Object.entries(readings).map(([sensor, value]) => [0, Number(sensor), value]) };
  return coapPacket([{ number: 3332, value: Buffer.from(`${model}#${id}#2`) }], Buffer.from(JSON.stringify(payload)));
}
