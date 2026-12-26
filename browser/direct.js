// A public progressive MP4 stays in the tab. Read only its sample tables and
// the selected GOPs, then send a standalone video fragment to the renderer.
(() => {
  if (globalThis.modeldDirectSource) return;
  const limit = 16 * 1024 * 1024;
  const invalid = '不支持此 MP4 结构，继续播放原片';
  const unavailable = '无法匿名分段读取此视频，继续播放原片';
  function require(condition, message = invalid) {
    if (!condition) throw Error(message);
  }

  function publicHost(host) {
    host = host.replace(/\.+$/, '');
    return host.includes('.') && !/^[\d.]+$|:|(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/i.test(host);
  }

  function ranges(video, signal) {
    const src = video.currentSrc;
    let url;
    try { url = new URL(src); } catch { throw Error(unavailable); }
    require(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      publicHost(location.hostname) && publicHost(url.hostname), unavailable);
    for (const key of url.searchParams.keys())
      require(!/^(?:auth(?:[_-]?key)?|authorization|password|cookie|session(?:id)?|(?:access[_-]?|id[_-]?)?token|api[_-]?key|sig(?:nature)?|x-(?:amz|goog)-.+)$/i.test(key), unavailable);
    let total, tag;
    function check() {
      signal.throwIfAborted();
      require(video.isConnected && video.currentSrc === src && !video.srcObject && !video.mediaKeys &&
        Number.isFinite(video.duration) && video.duration > 0 && video.duration <= 604800, unavailable);
    }
    async function read(start, size) {
      check();
      require(start >= 0 && size > 0 && size <= limit && Number.isSafeInteger(start + size) &&
        (total === undefined || start + size <= total));
      let response, reader;
      try {
        response = await fetch(src, {
          method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors',
          redirect: 'error', cache: 'no-store', targetAddressSpace: 'public',
          headers: {Range: 'bytes=' + start + '-' + (start + size - 1)},
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
        });
        require(response.status === 206 && !response.redirected && response.body);
        const headers = response.headers, range = headers.get('Content-Range');
        // Cross-origin CDNs need not expose Content-Range or ETag to scripts.
        if (range !== null) {
          const m = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(range);
          require(m && Number(m[1]) === start && Number.isSafeInteger(Number(m[3])));
          total ??= Number(m[3]);
          require(total === Number(m[3]) && Number(m[2]) + 1 === Math.min(total, start + size));
          if (start === 0) size = Math.min(size, total);
        }
        const etag = headers.get('ETag'), length = headers.get('Content-Length');
        if (etag) { tag ??= etag; require(tag === etag); }
        require((length === null || Number(length) === size) && (!headers.has('Content-Encoding') ||
          headers.get('Content-Encoding') === 'identity'));
        reader = response.body.getReader();
        const bytes = new Uint8Array(size);
        let used = 0;
        for (;;) {
          const {value, done} = await reader.read();
          if (done) break;
          check();
          require(value.length <= size - used);
          bytes.set(value, used);
          used += value.length;
        }
        require(used === size);
        check();
        return bytes;
      } catch {
        try { await (reader || response?.body)?.cancel(); } catch {}
        signal.throwIfAborted();
        throw Error(unavailable);
      }
    }
    return {read, check, total: () => total};
  }

  function u32(bytes, offset = 0) {
    require(offset >= 0 && offset + 4 <= bytes.length);
    return bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
  }
  function u64(bytes, offset, signed = false) {
    const high = u32(bytes, offset);
    const n = (signed ? high | 0 : high) * 0x100000000 + u32(bytes, offset + 4);
    require(Number.isSafeInteger(n));
    return n;
  }
  const name = (b, i) => String.fromCharCode(...b.subarray(i, i + 4));
  function header(bytes, pos, remaining) {
    const size = u32(bytes, pos), length = size === 1 ? u64(bytes, pos + 8) : size || remaining;
    const skip = size === 1 ? 16 : 8;
    require(length >= skip && length <= remaining);
    return {type: name(bytes, pos + 4), length, skip};
  }
  function* boxes(bytes, pos = 0) {
    let count = 0;
    while (pos < bytes.length) {
      require(++count <= 1024);
      const {type, length, skip} = header(bytes, pos, bytes.length - pos);
      yield [type, bytes.subarray(pos + skip, pos + length)];
      pos += length;
    }
  }
  function box(bytes, type, optional = false) {
    for (const [key, payload] of boxes(bytes)) if (key === type) return payload;
    require(optional);
  }
  async function inspect(file) {
    let head = await file.read(0, 2048);
    let moov, mdat, offset = 0, base = 0;
    for (let count = 0; count < 64; count++) {
      const remaining = (file.total() ?? Number.MAX_SAFE_INTEGER) - offset;
      require(remaining >= 8);
      if (offset + 16 > base + head.length) {
        base = offset;
        head = await file.read(offset, Math.min(16, remaining));
      }
      const bytes = head.subarray(offset - base);
      const {type, length, skip} = header(bytes, 0, remaining);
      if (!count) require(type === 'ftyp');
      require(type !== 'moof' && type !== 'pssh');
      if (type === 'mdat') mdat = {start:offset + skip, end:offset + length};
      if (type === 'moov') {
        require(length > skip && length <= limit);
        if (bytes.length >= length) moov = bytes.subarray(skip, length);
        else {
          // Read the next free/mdat headers with the remaining sample tables.
          const missing = length - bytes.length;
          const ahead = mdat ? 0 : Math.min(32, remaining - length, limit - length);
          const tail = await file.read(offset + bytes.length, missing + ahead);
          moov = concat(bytes.subarray(skip), tail.subarray(0, missing));
          base = offset + length;
          head = tail.subarray(missing);
        }
      }
      if (moov && mdat) return {moov, mdat};
      offset += length;
    }
    throw Error(invalid);
  }

  function editTime(trak, movieScale, scale) {
    const edts = box(trak, 'edts', true);
    if (!edts) return {shift:0, end:Infinity};
    const table = box(edts, 'elst'), count = u32(table, 4), wide = table[0] === 1;
    require(table[0] <= 1 && count >= 1 && count <= 2);
    let begin = 0;
    for (let i = 0; i < count; i++) {
      const start = 8 + i * (wide ? 20 : 12);
      const length = (wide ? u64(table, start) : u32(table, start)) / movieScale;
      const time = wide ? u64(table, start + 8, true) : u32(table, start + 4) | 0;
      require(u32(table, start + (wide ? 16 : 8)) === 0x10000);
      if (time === -1 && !i) begin = length;
      else {
        require(time >= 0 && i === count - 1);
        return {shift:begin - time / scale, end:length ? begin + length : Infinity};
      }
    }
    throw Error(invalid);
  }
  function timeScale(bytes) {
    const n = u32(bytes, bytes[0] === 0 ? 12 : 20);
    require(bytes[0] <= 1 && n > 0);
    return n;
  }
  function count(table, width) {
    const n = u32(table, 4);
    require(n > 0 && 8 + width * n === table.length);
    return n;
  }
  function indexTrack({moov, mdat}, duration) {
    require(!box(moov, 'mvex', true) && !box(moov, 'pssh', true));
    const movieScale = timeScale(box(moov, 'mvhd'));
    let track;
    for (const [type, trak] of boxes(moov)) {
      if (type !== 'trak') continue;
      const mdia = box(trak, 'mdia');
      if (name(box(mdia, 'hdlr'), 8) !== 'vide') continue;
      require(!track);
      const scale = timeScale(box(mdia, 'mdhd'));
      const minf = box(mdia, 'minf'), stbl = box(minf, 'stbl');
      require(!box(stbl, 'senc', true) && !box(stbl, 'saiz', true));
      const dref = box(box(minf, 'dinf'), 'dref');
      require(u32(dref, 4) === 1 && u32(box(dref.subarray(8), 'url ')) === 1);
      track = {scale, stbl, edit:editTime(trak, movieScale, scale), entry:sampleEntry(box(stbl, 'stsd'))};
    }
    require(track);
    const {stbl, scale, entry, edit} = track;
    const stsz = box(stbl, 'stsz'), n = u32(stsz, 8), fixed = u32(stsz, 4);
    // Bound allocation before expanding run-length encoded sample tables.
    require(n > 0 && n <= 1000000 && stsz.length === (fixed ? 12 : 12 + 4 * n));
    const dts = new Float64Array(n + 1), cts = new Int32Array(n);
    const offsets = new Float64Array(n), sizes = new Uint32Array(n);
    const keys = new Uint32Array(n);
    for (const type of ['stts','ctts']) {
      const table = box(stbl, type, type === 'ctts');
      if (!table) continue;
      const rows = count(table, 8);
      require(table[0] <= 1);
      let pos = 0;
      for (let i = 0; i < rows; i++) {
        const run = u32(table, 8 + i * 8), value = u32(table, 12 + i * 8);
        require(run > 0 && pos + run <= n);
        if (type === 'stts') {
          require(value > 0);
          for (let j = 0; j < run; j++, pos++) dts[pos + 1] = dts[pos] + value;
        } else {
          require(table[0] === 1 || value <= 0x7fffffff);
          cts.fill(value, pos, pos + run);
          pos += run;
        }
      }
      require(pos === n);
    }
    const stsc = box(stbl, 'stsc'), co64 = box(stbl, 'co64', true), chunks = co64 || box(stbl, 'stco');
    const entries = count(stsc, 12), chunkCount = count(chunks, co64 ? 8 : 4);
    let row = 0, sample = 0, last = mdat.start, finish = 0;
    require(u32(stsc, 8) === 1 && chunkCount <= n);
    for (let chunk = 0; chunk < chunkCount; chunk++) {
      if (row + 1 < entries && u32(stsc, 20 + row * 12) === chunk + 1) row++;
      const samples = u32(stsc, 12 + row * 12);
      let byte = co64 ? u64(chunks, 8 + chunk * 8) : u32(chunks, 8 + chunk * 4);
      require(samples > 0 && sample + samples <= n && u32(stsc, 16 + row * 12) === 1 && byte >= last);
      for (let j = 0; j < samples; j++, sample++) {
        const size = fixed || u32(stsz, 12 + sample * 4);
        require(size > 0 && byte + size <= mdat.end);
        offsets[sample] = byte;
        sizes[sample] = size;
        byte += size;
        finish = Math.max(finish, dts[sample + 1] + cts[sample]);
      }
      last = byte;
    }
    require(sample === n && row + 1 === entries);
    const time = i => (dts[i] + cts[i]) / scale + edit.shift;
    const stss = box(stbl, 'stss', true), keyCount = stss ? count(stss, 4) : n;
    require(keyCount <= n);
    for (let i = 0; i < keyCount; i++) {
      keys[i] = stss ? u32(stss, 8 + i * 4) - 1 : i;
      require(keys[i] < n && (!i || (keys[i] > keys[i - 1] && time(keys[i]) > time(keys[i - 1]))));
    }
    const end = Math.min(duration, edit.end, finish / scale + edit.shift);
    return {n, scale, dts, cts, offsets, sizes, keys:keys.subarray(0, keyCount), time, end, entry};
  }

  function concat(...blocks) {
    const result = new Uint8Array(blocks.reduce((n, block) => n + block.length, 0));
    let cursor = 0;
    for (const block of blocks) { result.set(block, cursor); cursor += block.length; }
    return result;
  }
  const text = s => Uint8Array.from(s, c => c.charCodeAt(0));
  function words(...values) {
    const out = new Uint8Array(values.length * 4);
    const view = new DataView(out.buffer);
    values.forEach((v,i) => view.setUint32(i * 4, v));
    return out;
  }
  function atom(type, ...payload) {
    return concat(words(8 + payload.reduce((n, block) => n + block.length, 0)), text(type), ...payload);
  }
  const full = (type, flags, ...payload) => atom(type, words(flags), ...payload);
  function sampleEntry(stsd) {
    const entries = [...boxes(stsd, 8)];
    require(u32(stsd, 4) === 1 && entries.length === 1);
    const [codec, sample] = entries[0];
    const config = {avc1:'avcC', avc3:'avcC', hvc1:'hvcC', hev1:'hvcC', av01:'av1C', vp09:'vpcC'}[codec];
    require(config && sample.length >= 78 && sample.length <= 65536 && (u32(sample, 4) & 65535) === 1);
    const fields = sample.slice(0, 78);
    // Strip names, comments, original metadata and all non-display boxes.
    fields.fill(0, 8, 24);
    fields.fill(0, 42, 74);
    const keep = [];
    let found = false;
    for (const [type, data] of boxes(sample, 78)) {
      require(type !== 'sinf');
      if (type === config) found = true;
      else if (!['pasp','clap','fiel','clli','mdcv'].includes(type) &&
               !(type === 'colr' && ['nclx','nclc'].includes(name(data, 0)))) continue;
      keep.push(atom(type, data));
    }
    require(found);
    return atom(codec, fields, ...keep);
  }

  const brand = atom('ftyp', text('iso6'), words(1), text('iso6mp41'));
  const matrix = words(65536,0,0, 0,65536,0, 0,0,0x40000000);
  function init({scale, entry}, duration, delay) {
    require(duration > 0 && duration <= 0xffffffff && delay >= 0 && delay <= 0x7fffffff);
    const width = u32(entry, 32) >>> 16, height = u32(entry, 32) & 65535;
    const mvhd = full('mvhd', 0, words(0,0,scale,duration,65536,0x01000000,0,0), matrix, new Uint8Array(24), words(2));
    const tkhd = full('tkhd', 3, words(0,0,1,0,duration,0,0,0,0), matrix, words(width * 65536, height * 65536));
    const edit = delay ? atom('edts', full('elst', 0, words(1,duration,delay,65536))) : new Uint8Array();
    const mdhd = full('mdhd', 0, words(0,0,scale,duration,0x55c40000));
    const handler = full('hdlr', 0, words(0), text('vide'), words(0,0,0), new Uint8Array(1));
    const vmhd = full('vmhd', 1, words(0,0));
    const dinf = atom('dinf', full('dref', 0, words(1), full('url ', 1)));
    const stbl = atom('stbl', full('stsd', 0, words(1), entry), full('stts', 0, words(0)),
      full('stsc', 0, words(0)), full('stsz', 0, words(0,0)), full('stco', 0, words(0)));
    const trak = atom('trak', tkhd, edit, atom('mdia', mdhd, handler, atom('minf', vmhd, dinf, stbl)));
    return concat(brand, atom('moov', mvhd, trak, atom('mvex', full('trex', 0, words(1,1,0,0,0)))));
  }

  async function clip(file, table, position) {
    const {n, keys, offsets, sizes, dts, cts, time, scale} = table;
    if (!Number.isFinite(position) || position >= table.end || position + 0.005 < time(keys[0])) return null;
    let low = 0, high = keys.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (time(keys[mid]) <= position + 0.000001) low = mid;
      else high = mid;
    }
    const first = keys[low], start = time(first);
    require(start >= -0.005);
    let last, end, bytes;
    // End on a random access point. A 4 s target usually spans two GOPs.
    for (let i = low + 1; i <= keys.length; i++) {
      const next = keys[i] ?? n, until = next === n ? table.end : Math.min(table.end, time(next));
      const span = offsets[next - 1] + sizes[next - 1] - offsets[first];
      if (until - start > 16.000001 || next - first > 1024 || span + 16 * (next - first) + table.entry.length + 1024 > limit)
        break;
      last = next; end = until; bytes = span;
      if (end >= table.end || end - start >= 3.99) break;
    }
    require(last > first && end > start, '此视频关键帧间隔过大，继续播放原片');
    let min = 0, size = 0, latest = -Infinity;
    for (let i = first; i < last; i++) {
      const pts = time(i);
      require(pts + 0.005 >= start && pts < end + 0.005);
      latest = Math.max(latest, pts);
      min = Math.min(min, cts[i]);
      size += sizes[i];
    }
    const samples = last - first;
    // RIFE needs the first picture of the next GOP to interpolate across the
    // cut. Keep its real sample duration so the demuxer's source FPS stays
    // accurate. The render interval remains [start, end), excluding this frame.
    if (last < n && end < table.end && latest < end && time(last) === end && last - first < 1024) {
      const span = offsets[last] + sizes[last] - offsets[first];
      const shifted = Math.min(min, cts[last]);
      if (span + 16 * (last - first + 1) + table.entry.length + 1024 <= limit &&
          cts[first] - shifted <= 0x7fffffff) {
        bytes = span;
        min = shifted;
        size += sizes[last];
        last++;
      }
    }
    // Make composition offsets unsigned, with a single edit to place the
    // first presented frame at t=0 even for signed CTTS and B-frames.
    const initialization = init(table, Math.round((end - start) * scale), cts[first] - min);
    const records = new Uint8Array(16 * (last - first)), view = new DataView(records.buffer);
    for (let i = first, k = low; i < last; i++) {
      const p = 16 * (i - first), sync = i === keys[k];
      if (sync) k++;
      view.setUint32(p, dts[i + 1] - dts[i]);
      view.setUint32(p + 4, sizes[i]);
      view.setUint32(p + 8, sync ? 0x02000000 : 0x01010000);
      view.setUint32(p + 12, cts[i] - min);
    }
    const trun = full('trun', 0xf01, words(last - first, 0), records);
    const moof = atom('moof', full('mfhd', 0, words(1)), atom('traf',
      full('tfhd', 0x020000, words(1)), full('tfdt', 0x01000000, words(0,0)), trun));
    new DataView(moof.buffer).setUint32(moof.length - records.length - 4, moof.length + 8);
    const prefix = concat(initialization, moof, words(size + 8), text('mdat'));
    require(prefix.length + size <= limit);
    const input = await file.read(offsets[first], bytes);
    const data = new Uint8Array(prefix.length + size);
    data.set(prefix);
    let cursor = prefix.length;
    for (let i = first; i < last; i++) {
      const begin = offsets[i] - offsets[first];
      data.set(input.subarray(begin, begin + sizes[i]), cursor);
      cursor += sizes[i];
    }
    // Subtraction of two absolute media times can turn a 16 s difference
    // into 16.000000000000004, beyond the native bridge's hard limit.
    if (end - start > 16) end = start + (16 - Number.EPSILON * end);
    return {data, start, end, offset:start, samples};
  }

  globalThis.modeldDirectSource = async (video, signal) => {
    const local = new AbortController();
    const file = ranges(video, signal ? AbortSignal.any([signal, local.signal]) : local.signal);
    let table = indexTrack(await inspect(file), video.duration);
    return {
      async read(position) { file.check(); return clip(file, table, position); },
      destroy() { local.abort(); table = null; }
    };
  };
})();
