import assert from 'node:assert/strict';
import {test} from 'node:test';
import '../browser/fragments.js';

// Small container fixtures with synthetic payloads. No website bytes or FFmpeg
// installation are needed for the parser's structural and clock tests.
const join = (...chunks) => Buffer.concat(chunks);
const ascii = value => Buffer.from(value, 'ascii');
const u32 = (...values) => {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((n, i) => out.writeUInt32BE(n >>> 0, i * 4));
  return out;
};
const box = (id, ...parts) => {
  const payload = join(...parts);
  return join(u32(payload.length + 8), ascii(id), payload);
};
function mp4Init({codec = 'av01', handler = 'vide', extra = Buffer.alloc(0), duplicate, edit} = {}) {
  const description = box(codec, Buffer.alloc(78), box(codec === 'av01' ? 'av1C' : 'avcC', u32(0)), extra);
  const stbl = box('stbl', box('stsd', u32(0, 1), description));
  const mdia = box('mdia', box('mdhd', u32(0, 0, 0, 1000)), box('hdlr', u32(0, 0), ascii(handler)), box('minf', stbl));
  const edits = edit ? box('edts', box('elst', u32(0, 1, 0, edit, 65536))) : Buffer.alloc(0);
  const trak = box('trak', box('tkhd', u32(3, 0, 0, 1)), mdia, edits);
  const mvex = box('mvex', box('trex', u32(0, 1, 1, 20, 4, 0)));
  return join(box('ftyp', ascii('iso6')), box('moov', mvex, trak, ...(duplicate ? [trak] : [])));
}
function part({time = 5000, high = 0, duration = 40, flags = 0, extra = Buffer.alloc(0), size = 4,
  track = 1, offset = 0, cts, extended = false} = {}) {
  const header = box('tfhd', u32(0x2000a, track, 1, duration));
  const clock = box('tfdt', high ? u32(1 << 24, high, time) : u32(0, time));
  function make(position) {
    const run = cts
      ? u32(0x1000e01, 2, position, size, flags, cts[0], size, 0x10000, cts[1])
      : u32(0x601, 2, position, size, flags, size, 0x10000);
    return box('moof', box('mfhd', u32(0, 1)), box('traf', header, clock, box('trun', run), extra));
  }
  const payload = u32(1, 2);
  const data = extended ? join(u32(1), ascii('mdat'), u32(0, 24), payload) : box('mdat', payload);
  return join(make(make(0).length + (extended ? 16 : 8) + offset), data);
}
function parser(mime = 'video/mp4; codecs="av01.0.08M.08"') {
  const received = [];
  const p = globalThis.modeldFragmentParser(mime, event => received.push(event));
  return {...p, received};
}

test('AV1 and H.264 complete arbitrary append boundaries including split extended headers', () => {
  for (const codec of ['av01', 'avc1']) {
    const init = mp4Init({codec}), segment = part({extended:true});
    const input = join(init, box('sidx', u32(0)), segment);
    for (const width of [1, 2, 7, 13, 16384]) {
      const p = parser('video/mp4; codecs="' + codec + '"');
      for (let i = 0; i < input.length; i += width) {
        const scratch = Uint8Array.from(input.subarray(i, i + width));
        assert.equal(p.append(scratch, 0.75), true);
        scratch.fill(0);
        if (i + width < input.length) assert.equal(p.received.length, 0);
      }
      assert.equal(p.received.length, 1);
      const [{data, ...record}] = p.received;
      assert.deepEqual(record, {codec, start:5.75, end:5.83, samples:2, offset:0.75});
      assert.deepEqual(Buffer.from(data), join(init, segment));
    }
  }
});

test('one append may contain a new init and multiple independent fragments', () => {
  const p = parser();
  const bytes = join(mp4Init(), part(), part({time:5080}), mp4Init({codec:'avc1'}), part({time:5160}));
  assert.equal(p.append(bytes), true);
  assert.deepEqual(p.received.map(r => [r.codec, r.start, r.end]), [
    ['av01', 5, 5.08], ['av01', 5.08, 5.16], ['avc1', 5.16, 5.24]
  ]);
  for (const r of p.received) assert.equal(r.data.byteLength, r.data.buffer.byteLength);
});

test('presentation clock includes the edit, signed composition offsets and 64-bit tfdt', () => {
  const p = parser();
  p.append(join(mp4Init({edit:100}), part({high:1, cts:[40,-40]})), -3);
  assert.equal(p.received[0].start, (2 ** 32 + 4900) / 1000 - 3);
  assert.equal(p.received[0].end, (2 ** 32 + 4980) / 1000 - 3);
});

test('seek clears partial bytes, and a full reset cannot reuse an old track', () => {
  const p = parser();
  p.append(join(mp4Init(), part().subarray(0, -1)));
  p.reset(true);
  p.append(part({time:7000}), 1);
  assert.deepEqual(p.received.map(r => r.start), [8]);
  p.reset();
  p.append(part());
  assert.equal(p.received.length, 1);
  p.append(join(mp4Init(), part({time:8000, flags:0x10000}), part({time:9000})));
  assert.deepEqual(p.received.map(r => r.start), [8,9]);
});

test('rejects muxed, protected, oversized, malformed, mismatched and overlong fragments', () => {
  for (const input of [
    join(mp4Init({duplicate:true}), part()), join(mp4Init({handler:'soun'}), part()),
    join(mp4Init({codec:'encv'}), part()), join(mp4Init({extra:box('sinf')}), part()),
    join(mp4Init(), box('pssh'), part()), join(mp4Init(), part({extra:box('senc')})),
    join(mp4Init(), part({extra:box('sgpd', u32(0), ascii('seig'))})),
    join(mp4Init(), part({track:2})), join(mp4Init(), part({size:5})),
    join(mp4Init(), part({offset:1})), join(mp4Init(), part({duration:8001})),
    join(u32(16 * 1024 * 1024 + 1), ascii('mdat')), join(u32(0), ascii('moof'))
  ]) {
    const p = parser();
    assert.equal(p.append(input), false);
    assert.equal(p.received.length, 0);
    assert.equal(p.append(join(mp4Init(), part())), true);
    assert.equal(p.received.length, 1);
  }
  assert.equal(parser('audio/mp4').append(join(mp4Init(), part())), false);
  assert.equal(parser().append(join(mp4Init(), part()), NaN), false);
});

const b = (...values) => Buffer.from(values);
function ebml(id, ...parts) {
  const body = join(...parts);
  assert.ok(body.length < 127);
  return join(Buffer.from(id, 'hex'), b(128 + body.length), body);
}
const segment = b(0x18,0x53,0x80,0x67);
function webmInit({encrypted, audio, duplicate, duration = true} = {}) {
  const ebmlHeader = ebml('1a45dfa3', ebml('4282', ascii('webm')));
  const info = ebml('1549a966', ebml('2ad7b1', u32(1000000)));
  const entry = ebml('ae', ebml('d7', b(1)), ebml('83', b(audio ? 2 : 1)), ebml('86', ascii('V_VP9')),
    ...(duration ? [ebml('23e383', u32(40000000))] : []), ...(encrypted ? [ebml('6d80')] : []));
  return join(ebmlHeader, segment, b(0x41,0x00), ebml('114d9b74'), info,
    ebml('1654ae6b', entry, ...(duplicate ? [entry] : [])));
}
function cluster(time, {unknown, group, flags = 128, track = 1} = {}) {
  const payload = b(128 + track, 0, 0, flags, 0x1f, 0x43, 0xb6, 0x75);
  const first = group ? ebml('a0', ebml('a1', payload)) : ebml('a3', payload);
  const second = group ? ebml('a0', ebml('a1', b(129,0,40,0,1)), ebml('9b', b(50)))
    : ebml('a3', b(129,0,40,0,2));
  const bytes = ebml('1f43b675', ebml('e7', u32(time)), first, second);
  if (unknown) bytes[4] = 0xff;
  return bytes;
}

test('WebM reconstructs independent Segments with SimpleBlock and BlockGroup clocks', () => {
  const p = parser('video/webm; codecs="vp09.00.51.08"');
  const bytes = join(webmInit(), cluster(5400), cluster(5480, {group:true}));
  for (const byte of bytes) assert.equal(p.append(b(byte), 2), true);
  assert.equal(p.received.length, 2);
  for (const [index, r] of p.received.entries()) {
    assert.equal(r.codec, 'V_VP9');
    assert.equal(r.samples, 2);
    assert.ok(Math.abs(r.start - [7.4,7.48][index]) < 1e-9);
    assert.ok(Math.abs(r.end - [7.48,7.57][index]) < 1e-9);
    const content = Buffer.from(r.data);
    assert.ok(content.includes(join(segment,b(0xff))));
    assert.ok(!content.includes(Buffer.from('114d9b74', 'hex')));
  }
});

test('an unknown-length WebM cluster waits for a real element boundary, ignoring payload markers', () => {
  const p = parser('video/webm');
  const first = join(webmInit({duration:false}), cluster(0,{unknown:true}));
  p.append(first);
  assert.equal(p.received.length, 0);
  for (const byte of cluster(80)) assert.equal(p.append(b(byte)), true);
  assert.deepEqual(p.received.map(r => r.start), [0,0.08]);
  assert.equal(p.received[0].end, 0.08);
});

test('WebM excludes encrypted tracks, extra tracks, lacing and non-key clusters', () => {
  for (const bytes of [
    join(webmInit({encrypted:true}), cluster(0)), join(webmInit({audio:true}), cluster(0)),
    join(webmInit({duplicate:true}), cluster(0)), join(webmInit(), cluster(0,{track:2})),
    join(webmInit(), cluster(0,{flags:130})), join(webmInit(), cluster(0,{flags:0}))
  ]) {
    const p = parser('video/webm');
    p.append(bytes);
    assert.equal(p.received.length, 0);
  }
});
