// Strict, IDL-driven Borsh decoder for Anchor event-CPI payloads.
// A payload must be consumed exactly: bytes missing or left over are errors.

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_INDEX = new Map([...BASE58].map((c, i) => [c, i]));

export function base58Decode(text) {
  const bytes = [];
  for (const char of text) {
    let carry = BASE58_INDEX.get(char);
    if (carry === undefined) throw new Error('invalid base58 character');
    for (let i = 0; i < bytes.length; i += 1) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const char of text) {
    if (char !== '1') break;
    bytes.push(0);
  }
  return Buffer.from(bytes.reverse());
}

export function base58Encode(raw) {
  const digits = [0];
  for (const byte of raw) {
    let carry = byte;
    for (let i = 0; i < digits.length; i += 1) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let prefix = '';
  for (const byte of raw) {
    if (byte !== 0) break;
    prefix += '1';
  }
  if (digits.length === 1 && digits[0] === 0) return prefix;
  return prefix + digits.reverse().map((d) => BASE58[d]).join('');
}

export const EVENT_IX_TAG = Buffer.from('e445a52e51cb9a1d', 'hex');

const SIZES = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, u128: 16, i128: 16 };

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  take(n) {
    if (this.pos + n > this.buf.length)
      throw new Error(`truncated: need ${n} at ${this.pos}, have ${this.buf.length - this.pos}`);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  int(kind) {
    const b = this.take(SIZES[kind]);
    let v = 0n;
    for (let i = b.length - 1; i >= 0; i -= 1) v = (v << 8n) | BigInt(b[i]);
    if (kind.startsWith('i')) {
      const bits = BigInt(b.length * 8);
      if (v >> (bits - 1n)) v -= 1n << bits;
    }
    return v;
  }
}

export class IdlDecoder {
  constructor(idl) {
    this.types = new Map(idl.types.map((t) => [t.name, t]));
    this.events = new Map(
      idl.events.map((e) => [Buffer.from(e.discriminator).toString('hex'), e.name]),
    );
  }

  /** Decode one event-CPI instruction payload (already base58-decoded). */
  decodeEvent(data) {
    if (data.length < 16 || !data.subarray(0, 8).equals(EVENT_IX_TAG))
      return { kind: 'not-event' };
    const disc = data.subarray(8, 16).toString('hex');
    const name = this.events.get(disc);
    if (!name) return { kind: 'unknown-discriminator', disc, length: data.length - 16 };
    const reader = new Reader(data.subarray(16));
    const value = this.read(reader, { defined: { name } }, {});
    if (reader.pos !== reader.buf.length)
      throw Object.assign(new Error(`${reader.buf.length - reader.pos} bytes left over`), { event: name });
    return { kind: 'event', name, value, length: reader.buf.length };
  }

  read(r, type, env) {
    if (typeof type === 'string') {
      if (type in SIZES) return r.int(type);
      if (type === 'bool') {
        const b = r.take(1)[0];
        if (b > 1) throw new Error(`invalid bool ${b}`);
        return b === 1;
      }
      if (type === 'pubkey') return base58Encode(r.take(32));
      if (type === 'string') return r.take(Number(r.int('u32'))).toString('utf8');
      throw new Error(`unsupported type ${type}`);
    }
    if (type.generic) return this.read(r, env[type.generic], env);
    if (type.array) {
      const [inner, len] = type.array;
      if (inner === 'u8') return r.take(len).toString('hex');
      return Array.from({ length: len }, () => this.read(r, inner, env));
    }
    if (type.vec) return Array.from({ length: Number(r.int('u32')) }, () => this.read(r, type.vec, env));
    if (type.option) {
      const tag = r.take(1)[0];
      if (tag > 1) throw new Error(`invalid option tag ${tag}`);
      return tag === 1 ? this.read(r, type.option, env) : null;
    }
    if (type.defined) {
      const def = this.types.get(type.defined.name);
      if (!def) throw new Error(`unknown type ${type.defined.name}`);
      const inner = {};
      (def.generics || []).forEach((g, i) => {
        const arg = type.defined.generics?.[i];
        if (!arg) throw new Error(`missing generic ${g.name} for ${def.name}`);
        inner[g.name] = this.resolve(arg.type, env);
      });
      return this.readDef(r, def, inner);
    }
    throw new Error(`unsupported type ${JSON.stringify(type)}`);
  }

  resolve(type, env) {
    return type && type.generic ? env[type.generic] : type;
  }

  readFields(r, fields, env) {
    if (!fields) return null;
    if (fields.length && typeof fields[0] === 'object' && 'name' in fields[0]) {
      const out = {};
      for (const f of fields) out[f.name] = this.read(r, f.type, env);
      return out;
    }
    return fields.map((t) => this.read(r, t, env));
  }

  readDef(r, def, env) {
    const t = def.type;
    if (t.kind === 'struct') return this.readFields(r, t.fields, env);
    if (t.kind === 'enum') {
      const idx = r.take(1)[0];
      const variant = t.variants[idx];
      if (!variant) throw new Error(`invalid ${def.name} variant ${idx}`);
      return variant.fields
        ? { [variant.name]: this.readFields(r, variant.fields, env) }
        : variant.name;
    }
    if (t.kind === 'type') return this.read(r, t.alias, env);
    throw new Error(`unsupported def kind ${t.kind}`);
  }
}
