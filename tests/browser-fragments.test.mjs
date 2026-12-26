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
function webmInit({encrypted, audio, duplicate, duration = true, nanos = 40000000} = {}) {
  const ebmlHeader = ebml('1a45dfa3', ebml('4282', ascii('webm')));
  const info = ebml('1549a966', ebml('2ad7b1', u32(1000000)));
  const entry = ebml('ae', ebml('d7', b(1)), ebml('83', b(audio ? 2 : 1)), ebml('86', ascii('V_VP9')),
    ...(duration ? [ebml('23e383', u32(nanos))] : []), ...(encrypted ? [ebml('6d80')] : []));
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

test('WebM restores quantized CFR durations only when every timestamp follows that cadence', () => {
  for (const [nanos, frame] of [[33333333,1/30], [16666667,1/60], [16683333,1001/60000]]) {
    const p = parser('video/webm');
    const frames = (time, diff) => ebml('1f43b675', ebml('e7',u32(time)),
      ...Array.from({length:9}, (_, i) => {
        const pts = Math.round(i * frame * 1000) + (i === 2 ? diff : 0);
        return ebml('a3', b(129, pts >>> 8, pts, i ? 0 : 128, 1));
      }));
    p.append(join(webmInit({nanos}), frames(2000,0), frames(3000,8)));
    assert.equal(p.received[0].end, 2 + 9 * frame);
    assert.ok(Math.abs(p.received[1].end - (3 + Math.round(8 * frame * 1000) / 1000 + frame)) < 1e-9);
  }
  // Opposite one-tick errors cannot both come from rounding one clock.
  const irregular = parser('video/webm');
  irregular.append(join(webmInit(), ebml('1f43b675', ebml('e7', b(0)),
    ...[0, 39, 81].map(pts => ebml('a3', b(129, 0, pts, pts ? 0 : 128, 1))))));
  assert.equal(irregular.received[0].end, .121);
});

const lookahead = globalThis.modeldFragmentLookahead;

test('ISO BMFF lookahead adds exactly the following sync sample, preserving PTS and the original bytes', () => {
  for (const [codec, high, cts, extended] of [
    ['av01',0,undefined,false], ['avc1',0,undefined,true], ['av01',1,[8,8],false], ['avc1',1,[-5,-5],false]
  ]) {
    const p = parser(), init = mp4Init({codec});
    const a = part({time:5000, high, cts}), b = part({time:5080, high, cts, extended});
    p.append(join(init, a, b), 1.25);
    const [first, second] = p.received;
    const track = {};
    const joined = lookahead({...first, track}, {...second, track});
    assert.deepEqual(Buffer.from(joined.subarray(0, first.data.length)), join(init, a));
    assert.deepEqual(Buffer.from(joined.subarray(-4)), u32(1));
    assert.ok(joined.length < first.data.length + second.data.length);
    const check = parser();
    assert.ok(check.append(joined,1.25));
    assert.deepEqual(check.received.map(row => row.samples),[2,1]);
    assert.equal(check.received[1].start, second.start);
    assert.ok(Math.abs(check.received[1].end - second.start - .04) < 1e-8);
    assert.deepEqual(Buffer.from(second.data), join(init,b));
  }
});

test('WebM lookahead copies only the key block for SimpleBlock and BlockGroup', () => {
  for (const group of [false,true]) {
    const p = parser('video/webm');
    p.append(join(webmInit(),cluster(1000),cluster(1080,{group})));
    const joined = lookahead(...p.received);
    const verify = parser('video/webm');
    assert.ok(verify.append(joined));
    assert.deepEqual(verify.received.map(row => row.samples),[2,1]);
    assert.equal(verify.received[1].start,p.received[1].start);
    assert.ok(Math.abs(verify.received[1].end-1.12) < 1e-9);
  }
});

test('lookahead falls back unchanged across source, time, track, offset or sample-description changes', () => {
  const p = parser();
  const init = mp4Init(), next = part({time:5080});
  p.append(join(init,part(),next,part({time:5160})));
  const [first,second,third] = p.received;
  const other = parser();
  other.append(join(init,next));
  assert.equal(lookahead(first), first.data);
  assert.equal(lookahead(first,third), first.data);
  assert.equal(lookahead(first,other.received[0]), first.data);
  assert.equal(lookahead(first,{...second,track:{}}), first.data);
  assert.equal(lookahead(first,{...second,offset:3}), first.data);
  assert.equal(lookahead(first,{...second,start:0}), first.data);
  assert.equal(lookahead(first,{...second,data:second.data.slice()}), first.data);
  // The presentation timestamps touch, but decode order overlaps by a tick.
  p.append(part({time:5079, cts:[1,1]}));
  assert.equal(p.received.at(-1).start, first.end);
  assert.equal(lookahead(first,p.received.at(-1)), first.data);
  const alternate = mp4Init();
  alternate[11] ^= 1;
  p.append(join(alternate,next));
  assert.equal(lookahead(first,p.received.at(-1)), first.data);
  p.reset();
  p.append(join(init,next));
  assert.equal(lookahead(first,p.received.at(-1)), first.data);
  const webm = parser('video/webm');
  webm.append(join(webmInit(),cluster(1000),cluster(1080,{flags:136})));
  assert.equal(lookahead(...webm.received), webm.received[0].data);
});

test('the 16 MiB fragment limit includes lookahead bytes and both container headers', () => {
  const p = parser();
  p.append(mp4Init());
  const bytes = Buffer.alloc(65536);
  for (const [time,size] of [[5000,8*1024*1024-512],[5080,1024]]) {
    const prefix = part({time,size}).subarray(0,-8);
    prefix.writeUInt32BE(size*2+8,prefix.length-8);
    assert.ok(p.append(prefix));
    for (let remain = size*2; remain > 0; remain -= bytes.length)
      assert.ok(p.append(bytes.subarray(0,remain)));
  }
  assert.equal(p.received.length,2);
  assert.equal(lookahead(...p.received),p.received[0].data);
});

test('VFR reorder delay accepts a nearby next PTS only with consecutive decode time', () => {
  for (const [time,shift,accepted] of [[5080,17,true],[5081,17,false],[5080,-17,false],[5080,101,false]]) {
    const p = parser();
    p.append(join(mp4Init({codec:'avc1'}),part(),part({time,cts:[shift,shift]})));
    const [a,b] = p.received;
    const adjusted = lookahead(a,b);
    assert.equal(adjusted !== a.data, accepted);
    if (accepted) {
      const verify = parser();
      assert(verify.append(adjusted));
      assert.equal(verify.received[1].start,b.start);
    }
  }
});
