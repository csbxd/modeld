// Parse only clear, single-video-track MSE byte streams. SourceBuffer append
// boundaries need not match box, cluster, sample, or even header boundaries.
(() => {
  if (globalThis.modeldFragmentParser) return;
  const LIMIT = 16 * 1024 * 1024, INIT_LIMIT = 1024 * 1024, MAX_SAMPLES = 4096;
  function check(condition) {
    if (!condition) throw Error('Unsupported media fragment');
  }
  const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = bytes => String.fromCharCode(...bytes);
  function concat(...parts) {
    const size = parts.reduce((sum, bytes) => sum + bytes.length, 0);
    check(size <= LIMIT);
    const joined = new Uint8Array(size);
    let pos = 0;
    for (const part of parts) { joined.set(part, pos); pos += part.length; }
    return joined;
  }
  function one(elements, id) {
    const matches = elements.filter(entry => entry.id === id);
    check(matches.length === 1);
    return matches[0].body;
  }
  function optional(elements, id) {
    return elements.some(entry => entry.id === id) ? one(elements, id) : null;
  }

  // ISO BMFF. All offsets in a media fragment must be relative to its moof.
  const protectedBoxes = new Set(['pssh', 'sinf', 'senc', 'saiz', 'saio', 'tenc', 'encv', 'enca', 'uuid']);
  function box(bytes) {
    if (bytes.length < 8) return;
    const data = view(bytes), id = text(bytes.subarray(4, 8));
    const size = data.getUint32(0);
    if (size === 1 && bytes.length < 16) return;
    const header = size === 1 ? 16 : 8;
    const length = size === 1 ? Number(data.getBigUint64(8)) : size;
    check(!protectedBoxes.has(id) && length >= header && length <= LIMIT);
    return {id, header, length};
  }
  function boxes(bytes, from = 0) {
    const result = [];
    for (let pos = from; pos < bytes.length;) {
      const entry = box(bytes.subarray(pos));
      check(entry && pos + entry.length <= bytes.length && result.length < 512);
      const body = bytes.subarray(pos + entry.header, pos + entry.length);
      if (entry.id === 'sgpd' || entry.id === 'sbgp') check(text(body.subarray(4, 8)) !== 'seig');
      result.push({id: entry.id, body});
      pos += entry.length;
    }
    return result;
  }
  function mp4Track(bytes) {
    const movie = boxes(bytes), track = boxes(one(movie, 'trak'));
    const media = boxes(one(track, 'mdia'));
    check(text(one(media, 'hdlr').subarray(8, 12)) === 'vide');
    const samples = boxes(one(boxes(one(media, 'minf')), 'stbl'));
    const descriptions = one(samples, 'stsd'), entries = boxes(descriptions, 8);
    check(view(descriptions).getUint32(4) === 1 && entries.length === 1);
    const {id: codec, body} = entries[0];
    check(['av01', 'avc1', 'avc3', 'vp09'].includes(codec) && body.length >= 78);
    const config = boxes(body, 78);
    one(config, codec === 'av01' ? 'av1C' : codec === 'vp09' ? 'vpcC' : 'avcC');
    const field = bytes => {
      check(bytes[0] <= 1);
      return view(bytes).getUint32(bytes[0] ? 20 : 12);
    };
    const id = field(one(track, 'tkhd')), scale = field(one(media, 'mdhd'));
    const defaults = view(one(boxes(one(movie, 'mvex')), 'trex'));
    check(id && scale && defaults.getUint32(4) === id && defaults.getUint32(8) === 1);
    // MSE allows a single rate-1 edit. Chrome and FFmpeg both apply it to PTS.
    let edit = 0;
    const edits = optional(track, 'edts');
    if (edits) {
      const elst = view(one(boxes(edits), 'elst')), version = elst.getUint8(0);
      check(version <= 1 && elst.getUint32(4) === 1 && elst.getUint32(version ? 24 : 16) === 65536);
      edit = version ? Number(elst.getBigInt64(16)) : elst.getInt32(12);
      check(Number.isSafeInteger(edit) && edit >= 0);
    }
    return {codec, id, scale, edit, duration: defaults.getUint32(12),
      size: defaults.getUint32(16), flags: defaults.getUint32(20)};
  }

  function mp4Range(bytes, track) {
    const traf = boxes(one(boxes(bytes), 'traf'));
    const tfhd = view(one(traf, 'tfhd')), tfdt = view(one(traf, 'tfdt'));
    const flags = tfhd.getUint32(0), version = tfdt.getUint8(0);
    // No absolute base-data-offset, external sample descriptions or empty runs.
    check(!(flags & ~0x02003a) && tfhd.getUint32(4) === track.id && version <= 1);
    let pos = 8;
    const field = (bit, fallback) => flags & bit ? tfhd.getUint32((pos += 4) - 4) : fallback;
    check(field(2, 1) === 1);
    const duration = field(8, track.duration), size = field(16, track.size), defaults = field(32, track.flags);
    let dts = (version ? Number(tfdt.getBigUint64(4)) : tfdt.getUint32(4)) - track.edit;
    let start = Infinity, end = -Infinity, samples = 0, dataOffset = 0, dataSize = 0, sync = false;
    for (const {id, body} of traf) {
      if (id !== 'trun') continue;
      const run = view(body), flags = run.getUint32(0), count = run.getUint32(4);
      check(!(flags & ~0x01000f05) && count && samples + count <= MAX_SAMPLES);
      let cursor = 8;
      const next = () => run.getUint32((cursor += 4) - 4);
      if (flags & 1) {
        const offset = next();
        if (!samples) dataOffset = offset;
        else check(offset === dataOffset + dataSize);
      }
      const first = flags & 4 ? next() : defaults;
      for (let i = 0; i < count; i++) {
        const delta = flags & 0x100 ? next() : duration;
        const length = flags & 0x200 ? next() : size;
        const sampleFlags = flags & 0x400 ? next() : i ? defaults : first;
        const cts = flags & 0x800 ? next() : 0;
        const pts = dts + (flags >>> 24 ? cts | 0 : cts);
        check(delta && length && Number.isSafeInteger(pts + delta));
        if (!samples) sync = !(sampleFlags & 0x10000) && ((sampleFlags >>> 24) & 3) !== 1;
        start = Math.min(start, pts);
        end = Math.max(end, pts + delta);
        dts += delta;
        dataSize += length;
        samples++;
      }
      check(cursor === run.byteLength);
    }
    check(samples && dataOffset && dataSize <= LIMIT);
    return {start: start / track.scale, end: end / track.scale, samples, dataOffset, dataSize, sync};
  }

  function mp4() {
    let ftyp, init, track, fragment;
    return {
      reset(keep) {
        ftyp = fragment = null;
        if (!keep) init = track = null;
      },
      header: box,
      consume({id, header}, bytes, offset, send) {
        const body = bytes.subarray(header);
        if (id === 'ftyp') {
          this.reset(false);
          check(bytes.length <= INIT_LIMIT);
          ftyp = bytes.slice();
        } else if (id === 'moov') {
          check(ftyp && ftyp.length + bytes.length <= INIT_LIMIT);
          track = mp4Track(body);
          init = concat(ftyp, bytes);
          ftyp = null;
        } else if (id === 'moof' && init) {
          check(bytes.length <= INIT_LIMIT);
          fragment = {range: mp4Range(body, track), bytes: bytes.slice(), offset};
        } else if (id === 'mdat' && fragment) {
          const {range, bytes: moof, offset: firstOffset} = fragment;
          fragment = null;
          check(offset === firstOffset && range.dataOffset === moof.length + header && range.dataSize === body.length);
          if (range.sync) send(range, track.codec, init, moof, bytes);
        }
      }
    };
  }

  // WebM. Only copy the EBML header, Info and a validated video Tracks element.
  // A fresh unknown-sized Segment avoids stale seek offsets into the full file.
  const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, INFO = 0x1549a966, TRACKS = 0x1654ae6b, CLUSTER = 0x1f43b675;
  const segmentHeader = Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0xff);
  const boundaries = new Set([EBML, SEGMENT, INFO, TRACKS, CLUSTER, 0x1c53bb6b, 0x114d9b74, 0x1254c367]);
  function vint(bytes, pos, id = false) {
    if (pos >= bytes.length) return;
    const first = bytes[pos], width = Math.clz32(first) - 23;
    check(width <= (id ? 4 : 8));
    if (pos + width > bytes.length) return;
    const mask = (256 >>> width) - 1;
    let value = id ? first : first & mask;
    let unknown = !id && value === mask;
    for (let i = 1; i < width; i++) {
      const byte = bytes[pos + i];
      value = value * 256 + byte;
      if (byte !== 255) unknown = false;
    }
    check(unknown || Number.isSafeInteger(value));
    return {value: unknown ? Infinity : value, width};
  }
  function element(bytes) {
    const tag = vint(bytes, 0, true);
    const size = tag && vint(bytes, tag.width);
    if (!size) return;
    const header = tag.width + size.width;
    return {id: tag.value, header, length: header + size.value};
  }
  function elements(bytes) {
    const result = [];
    for (let pos = 0; pos < bytes.length;) {
      const item = element(bytes.subarray(pos));
      check(item && pos + item.length <= bytes.length && result.length < MAX_SAMPLES + 64);
      check(![0x6d80, 0x6240, 0x5035].includes(item.id)); // ContentEncodings / ContentEncryption
      result.push({id: item.id, body: bytes.subarray(pos + item.header, pos + item.length)});
      pos += item.length;
    }
    return result;
  }
  function uint(bytes) {
    check(bytes.length >= 1 && bytes.length <= 8);
    let value = 0;
    for (const byte of bytes) value = value * 256 + byte;
    check(Number.isSafeInteger(value));
    return value;
  }
  function webmTrack(bytes) {
    const track = elements(one(elements(bytes), 0xae));
    check(uint(one(track, 0x83)) === 1 && !optional(track, 0x23314f) && !optional(track, 0x56aa));
    const name = one(track, 0x86);
    check(name.length <= 8 && ['V_VP9', 'V_VP8', 'V_AV1'].includes(text(name)));
    const duration = optional(track, 0x23e383);
    return {codec: text(name), id: uint(one(track, 0xd7)), duration: duration ? uint(duration) / 1e9 : 0};
  }
  function webmRange(bytes, track, scale) {
    const cluster = elements(bytes), base = uint(one(cluster, 0xe7));
    let samples = 0, start = Infinity, last = -Infinity, tail = 0, sync = false;
    for (const {id, body} of cluster) {
      if (id !== 0xa3 && id !== 0xa0) continue;
      const group = id === 0xa0 ? elements(body) : null;
      const block = group ? one(group, 0xa1) : body;
      const number = vint(block, 0);
      check(number?.value === track.id && number.width + 3 < block.length);
      const pts = base + view(block).getInt16(number.width);
      const flags = block[number.width + 2];
      check(!(flags & 6) && Number.isSafeInteger(pts) && samples < MAX_SAMPLES); // no lacing
      if (!samples) sync = group ? !group.some(entry => entry.id === 0xfb) : !!(flags & 0x80);
      start = Math.min(start, pts);
      if (pts >= last) {
        last = pts;
        const duration = group && optional(group, 0x9b);
        tail = duration ? uint(duration) * scale : track.duration;
      }
      samples++;
    }
    if (!tail && samples > 1) tail = (last - start) * scale / (samples - 1);
    check(samples && tail);
    return {start: start * scale, end: last * scale + tail, samples, sync};
  }
  function webm() {
    let ebml, info, init, scale, track, cursor = 0;
    return {
      reset(keep) {
        cursor = 0;
        ebml = info = null;
        if (!keep) init = scale = track = null;
      },
      header(bytes) {
        const item = element(bytes);
        if (!item) return;
        if (item.id === SEGMENT) return {...item, length: item.header};
        if (item.length !== Infinity) return item;
        check(item.id === CLUSTER);
        // Unknown-size clusters end at the next top-level element. Read
        // children by length, never by searching for markers in video data.
        cursor ||= item.header;
        while (cursor < bytes.length) {
          const child = element(bytes.subarray(cursor));
          if (!child) break;
          if (boundaries.has(child.id)) {
            item.length = cursor;
            cursor = 0;
            return item;
          }
          check(child.length <= LIMIT - cursor);
          if (cursor + child.length > bytes.length) break;
          cursor += child.length;
        }
      },
      consume({id, header}, bytes, offset, send) {
        const body = bytes.subarray(header);
        if (id === EBML) {
          this.reset(false);
          check(bytes.length <= INIT_LIMIT);
          const type = one(elements(body), 0x4282);
          check(type.length === 4 && text(type) === 'webm');
          ebml = bytes.slice();
        } else if (id === SEGMENT) {
          check(ebml && !init);
        } else if (id === INFO) {
          check(ebml && ebml.length + bytes.length <= INIT_LIMIT);
          const ticks = optional(elements(body), 0x2ad7b1);
          scale = ticks ? uint(ticks) / 1e9 : 0.001;
          check(scale > 0);
          info = bytes.slice();
        } else if (id === TRACKS) {
          check(ebml && info && ebml.length + segmentHeader.length + info.length + bytes.length <= INIT_LIMIT);
          track = webmTrack(body);
          init = concat(ebml, segmentHeader, info, bytes);
          ebml = info = null;
        } else if (id === CLUSTER && init) {
          const range = webmRange(body, track, scale);
          if (range.sync) send(range, track.codec, init, bytes);
        }
      }
    };
  }

  globalThis.modeldFragmentParser = (mime, emit) => {
    const type = String(mime).split(';')[0].trim().toLowerCase();
    const parser = type === 'video/mp4' ? mp4() : type === 'video/webm' ? webm() : null;
    let buffer = new Uint8Array(0), used = 0, offset = 0;
    function reset(keepInit = false) {
      parser?.reset(keepInit);
      buffer = new Uint8Array(0);
      used = 0;
    }
    function send(range, codec, ...parts) {
      const {start, end, samples} = range;
      check(Number.isFinite(start + offset) && Number.isFinite(end + offset) && end > start && end - start <= 16);
      emit({data: concat(...parts), start: start + offset, end: end + offset, offset, samples, codec});
    }
    function append(chunk, timestampOffset = 0) {
      if (!parser) return false;
      try {
        check(Number.isFinite(timestampOffset));
        if (timestampOffset !== offset) {
          if (used) reset(true);
          offset = timestampOffset;
        }
        const input = new Uint8Array(chunk.buffer || chunk, chunk.byteOffset || 0, chunk.byteLength);
        for (let pos = 0; pos < input.length;) {
          const count = Math.min(LIMIT - used, input.length - pos);
          check(count > 0);
          // Geometric growth avoids quadratic copying of large mdats delivered
          // in many small appends. Never retain a caller-owned backing store.
          if (used + count > buffer.length) {
            const next = new Uint8Array(Math.min(LIMIT, Math.max(65536, 2 * buffer.length, used + count)));
            next.set(buffer.subarray(0, used));
            buffer = next;
          }
          buffer.set(input.subarray(pos, pos + count), used);
          used += count;
          pos += count;
          let cursor = 0;
          while (cursor < used) {
            const bytes = buffer.subarray(cursor, used);
            const entry = parser.header(bytes);
            if (!entry) break;
            check(entry.length > 0 && entry.length <= LIMIT);
            if (entry.length > bytes.length) break;
            parser.consume(entry, bytes.subarray(0, entry.length), offset, send);
            cursor += entry.length;
          }
          if (cursor) {
            buffer.copyWithin(0, cursor, used);
            used -= cursor;
          }
        }
        return true;
      } catch {
        // Invalid media must neither escape into the site's appendBuffer nor
        // reuse a previous initialization segment for an unverified new track.
        reset();
        return false;
      }
    }
    return {append, reset};
  };
})();
