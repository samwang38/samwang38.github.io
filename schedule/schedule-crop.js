/* Local OCR and cropping for horizontal rosters.
 *
 * The date columns are located from the date numbers themselves: any run of numbers whose
 * x position grows evenly with its value (1, 2, 3 … 31) is the date header. Nothing depends
 * on a fixed position, on the START / END labels, or on grid lines being present.
 */
(() => {
  const assets = new URL('./ocr/', document.currentScript.src);
  const MAX_WORK_WIDTH = 2400;
  const MAX_WORK_PIXELS = 5_000_000;
  const MAX_SEGMENT_BYTES = 1_700_000; // the server accepts 2 MB for all three crops together
  let engine;

  // ── Pure helpers (covered by tests/crop.test.cjs) ──

  function normalizedName(value) {
    return String(value).normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}|!]+/gu, '');
  }

  // Characters that OCR regularly confuses are folded together before names are compared.
  function foldName(value) {
    return normalizedName(value).replace(/[1L|!]/g, 'I').replace(/[0Q]/g, 'O').replace(/5/g, 'S').replace(/8/g, 'B');
  }

  function median(values) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  function distance(a, b) {
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const current = [i];
      for (let j = 1; j <= b.length; j++) {
        current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      previous = current;
    }
    return previous[b.length];
  }

  // Groups boxes that share a text line. Each row is sorted from left to right.
  function groupRows(words) {
    const rows = [];
    for (const word of [...words].sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1))) {
      const center = (word.y0 + word.y1) / 2;
      const row = rows.at(-1);
      if (row && center - row.center < Math.max(6, (row.y1 - row.y0) * .55)) {
        row.words.push(word);
        row.center = row.words.reduce((sum, item) => sum + (item.y0 + item.y1) / 2, 0) / row.words.length;
        row.y0 = Math.min(row.y0, word.y0);
        row.y1 = Math.max(row.y1, word.y1);
      } else {
        rows.push({ words: [word], center, y0: word.y0, y1: word.y1 });
      }
    }
    rows.forEach(row => row.words.sort((a, b) => a.x0 - b.x0));
    return rows;
  }

  // Finds x = offset + pitch × day from the numbers in one text row.
  function fitDays(words, width) {
    const points = words
      .map(word => ({ text: word.text.replace(/[^0-9A-Za-z]/g, ''), x: (word.x0 + word.x1) / 2, word }))
      .filter(point => /^\d{1,2}$/.test(point.text))
      .map(point => ({ day: Number(point.text), x: point.x, word: point.word }))
      .filter(point => point.day >= 1 && point.day <= 31);
    let best = null;
    for (let i = 0; i < points.length; i++) {
      for (let j = 0; j < points.length; j++) {
        const gap = points[j].day - points[i].day;
        if (gap < 3) continue;
        const pitch = (points[j].x - points[i].x) / gap;
        if (pitch < 8 || pitch * 20 > width) continue;
        const offset = points[i].x - pitch * points[i].day;
        const inliers = new Map();
        for (const point of points) {
          const error = Math.abs(point.x - offset - pitch * point.day);
          if (error < pitch * .3 && !(inliers.get(point.day)?.error <= error)) inliers.set(point.day, { ...point, error });
        }
        if (!best || inliers.size > best.size) best = { size: inliers.size, inliers: [...inliers.values()] };
      }
    }
    if (!best || best.size < 8) return null;
    const days = best.inliers.map(point => point.day);
    if (Math.max(...days) - Math.min(...days) < 12) return null;
    const meanDay = days.reduce((a, b) => a + b, 0) / best.size;
    const meanX = best.inliers.reduce((sum, point) => sum + point.x, 0) / best.size;
    const pitch = best.inliers.reduce((sum, point) => sum + (point.day - meanDay) * (point.x - meanX), 0)
      / best.inliers.reduce((sum, point) => sum + (point.day - meanDay) ** 2, 0);
    return {
      pitch, offset: meanX - pitch * meanDay, days: new Set(days),
      y0: median(best.inliers.map(point => point.word.y0)), y1: median(best.inliers.map(point => point.word.y1)),
    };
  }

  // Chooses the row whose text matches the employee. Ambiguous matches are never guessed.
  function matchEmployee(rows, employee) {
    const target = normalizedName(employee);
    const folded = foldName(employee);
    if (!target) return null;
    const allowed = folded.length <= 2 ? 0 : folded.length <= 6 ? 1 : Math.floor(folded.length / 4);
    const ranked = [];
    for (const row of rows) {
      let best = null;
      for (let i = 0; i < row.words.length; i++) {
        for (let j = i; j < Math.min(row.words.length, i + 6); j++) {
          const words = row.words.slice(i, j + 1);
          const text = words.map(word => word.text).join(' ');
          const score = normalizedName(text) === target ? 0 : foldName(text) === folded ? .5 : 1 + distance(foldName(text), folded);
          if (!best || score < best.score) best = { score, text, words, row };
        }
      }
      if (best) ranked.push(best);
    }
    ranked.sort((a, b) => a.score - b.score);
    const [first, second] = ranked;
    if (!first || first.score > allowed + 1 || (second && second.score - first.score < (first.score < 1 ? .5 : 1))) return null;
    return {
      label: first.text.trim(), exact: first.score < 1,
      x0: Math.min(...first.words.map(word => word.x0)), x1: Math.max(...first.words.map(word => word.x1)),
      y0: Math.min(...first.words.map(word => word.y0)), y1: Math.max(...first.words.map(word => word.y1)),
    };
  }

  // Reads a year and month from free text, and returns null for anything ambiguous.
  function readPeriod(text) {
    const value = text.normalize('NFKC').toUpperCase().replace(/(\d)[ \t]*([年月])[ \t]*/g, '$1$2');
    const names = ['JAN(?:UARY)?', 'FEB(?:RUARY)?', 'MAR(?:CH)?', 'APR(?:IL)?', 'MAY', 'JUNE?', 'JULY?', 'AUG(?:UST)?', 'SEPT?(?:EMBER)?', 'OCT(?:OBER)?', 'NOV(?:EMBER)?', 'DEC(?:EMBER)?'];
    const pairs = [...value.matchAll(/(20\d{2})\s*(?:年|[\/.-])\s*(0?[1-9]|1[0-2])(?!\d)\s*(?:月|(?![\/.-]?\d))/g)].map(match => [Number(match[1]), Number(match[2])]);
    const unique = list => { const set = [...new Set(list)]; return set.length === 1 ? set[0] : null; };
    if (pairs.length && unique(pairs.map(String)) !== null) return { year: pairs[0][0], month: pairs[0][1] };
    const named = names.flatMap((name, i) => new RegExp(`(?:^|[^A-Z])${name}(?![A-Z])`).test(value) ? [i + 1] : []);
    const chinese = [...value.matchAll(/(?:^|\D)(1[0-2]|0?[1-9])\s*月/g)].map(match => Number(match[1]));
    return { year: unique((value.match(/(?:^|\D)20\d{2}(?!\d)/g) || []).map(match => Number(match.slice(-4)))), month: unique([...named, ...chinese]) };
  }

  // A wrong month would file every shift under the wrong dates, so ties and single sightings give null,
  // and a month whose length differs from the days on the image is not a candidate.
  function agreedPeriod(reads, days) {
    const fits = ({ year, month }) => new Date(year || 2028, month, 0).getDate() === days || (month === 2 && !year && days === 28);
    reads = reads.map(read => ({ ...read, month: read.month && fits(read) ? read.month : null }));
    const agreed = key => {
      const votes = new Map();
      reads.forEach(read => { if (read[key]) votes.set(read[key], (votes.get(read[key]) || 0) + 1); });
      const [first, second] = [...votes].sort((a, b) => b[1] - a[1]);
      return first && first[1] >= 2 && first[1] > (second?.[1] || 0) ? first[0] : null;
    };
    return { year: agreed('year'), month: agreed('month') };
  }

  // Flattens every cell to black text on white. Row-wise medians are the background, which
  // removes horizontal lines and cell colours; long vertical runs are grid lines.
  function flatten(pixels, width, height) {
    const gray = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) gray[i] = (pixels[p] * 299 + pixels[p + 1] * 587 + pixels[p + 2] * 114) / 1000;
    const ink = new Uint8Array(width * height);
    const radius = Math.max(12, Math.round(width / 50));
    const histogram = new Int32Array(256);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      histogram.fill(0);
      let level = 0, below = 0, count = 0; // `below` counts values smaller than `level`
      const add = (value, by) => { histogram[value] += by; count += by; if (value < level) below += by; };
      for (let x = 0; x < Math.min(radius, width); x++) add(gray[row + x], 1);
      for (let x = 0; x < width; x++) {
        if (x + radius < width) add(gray[row + x + radius], 1);
        if (x - radius - 1 >= 0) add(gray[row + x - radius - 1], -1);
        const half = count >> 1;
        while (below > half) { level--; below -= histogram[level]; }
        while (below + histogram[level] <= half) { below += histogram[level]; level++; }
        const contrast = Math.abs(gray[row + x] - level) - 12;
        ink[row + x] = contrast > 0 ? Math.min(255, contrast * 2) : 0;
      }
    }
    const longest = Math.round(width / 28);
    for (let x = 0; x < width; x++) {
      let start = -1, gap = 0;
      for (let y = 0; y <= height; y++) {
        const on = y < height && ink[y * width + x] > 30;
        if (on) { if (start < 0) start = y; gap = 0; continue; }
        if (start < 0 || (y < height && ++gap <= 3)) continue;
        if (y - gap - start > longest) for (let k = start; k < y; k++) ink[k * width + x] = 0;
        start = -1; gap = 0;
      }
    }
    return { gray, ink, width, height };
  }

  // Horizontal bands that contain text, with the number of separate words in each.
  function textBands({ ink, width, height }) {
    const gapLimit = Math.max(4, Math.round(width / 220));
    const bands = [];
    let open = null;
    for (let y = 0; y <= height; y++) {
      let dark = 0;
      if (y < height) for (let x = 0, p = y * width; x < width; x++, p++) if (ink[p] > 90) dark++;
      if (dark >= 3) { open ??= { y0: y }; open.y1 = y + 1; }
      else if (open && (y === height || y - open.y1 >= 2)) { if (open.y1 - open.y0 >= 6) bands.push(open); open = null; }
    }
    for (const band of bands) {
      let words = 0, last = -Infinity;
      for (let x = 0; x < width; x++) {
        let on = false;
        for (let y = band.y0; y < band.y1 && !on; y++) on = ink[y * width + x] > 90;
        if (!on) continue;
        if (x - last > gapLimit) words++;
        last = x;
      }
      band.words = words;
    }
    return bands;
  }

  // Strength of a straight line at one x (or y), measured against its immediate neighbours.
  function lineScore({ gray, width, height }, vertical, at, from, to) {
    const limit = vertical ? width : height;
    if (at < 3 || at >= limit - 3) return 0;
    const near = vertical ? 2 : 2 * width;
    const values = [];
    const step = Math.max(1, Math.floor((to - from) / 240));
    for (let k = Math.max(0, Math.round(from)); k < Math.min(vertical ? height : width, to); k += step) {
      const p = vertical ? k * width + at : at * width + k;
      values.push((gray[p - near] + gray[p + near]) / 2 - gray[p]);
    }
    return Math.abs(median(values));
  }

  function snap(page, vertical, target, reach, from, to) {
    let best = { at: target, score: 0 };
    for (let at = Math.round(target - reach); at <= target + reach; at++) {
      const score = lineScore(page, vertical, at, from, to);
      if (score > best.score + .5) best = { at, score };
    }
    return best.score >= 5 ? best : null;
  }

  function dayEdges(page, fit, count, from, to) {
    const edges = [];
    for (let i = 0; i <= count; i++) {
      const target = fit.offset + fit.pitch * (i + .5);
      const line = snap(page, true, target, fit.pitch * .3, from, to);
      edges.push(Math.max(0, Math.min(page.width, line ? line.at : target)));
    }
    return edges;
  }

  // The cell around `center`: its grid lines, or an even split of the row spacing without lines.
  function rowBounds(page, center, textHeight, spacing, from, to) {
    const reach = Math.max(textHeight * 2.2, (spacing || 0) * .9);
    const search = direction => {
      for (let step = Math.max(2, Math.round(textHeight * .35)); step <= reach; step++) {
        const at = Math.round(center + direction * step);
        if (lineScore(page, false, at, from, to) < 5) continue;
        const next = lineScore(page, false, at + direction, from, to);
        return next > lineScore(page, false, at, from, to) ? at + direction : at;
      }
      return null;
    };
    const half = (spacing || textHeight * 2) / 2;
    const top = search(-1), bottom = search(1);
    return {
      top: Math.max(0, top ?? center - half), bottom: Math.min(page.height, bottom ?? center + half),
    };
  }

  // ── Browser-only parts ──

  function loadEngine() {
    if (!engine) {
      engine = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = new URL('tesseract.min.js', assets);
        script.onload = () => resolve(window.Tesseract);
        script.onerror = () => {
          engine = undefined;
          script.remove();
          reject(new Error('無法載入文字辨識元件，請檢查網路後重試。'));
        };
        document.head.append(script);
      });
    }
    return engine;
  }

  function canvas(width, height) {
    if (!(width >= 1) || !(height >= 1)) throw new Error('班表裁切區域無效，請改用手動定位。');
    const result = document.createElement('canvas');
    result.width = Math.round(width);
    result.height = Math.round(height);
    return result;
  }

  function context(target) {
    const ctx = target.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, target.width, target.height);
    ctx.imageSmoothingQuality = 'high';
    return ctx;
  }

  function positionError(message, details = {}) {
    return Object.assign(new Error(message), { needsPosition: true }, details);
  }

  function renderInk({ ink, width, height }) {
    const result = canvas(width, height);
    const ctx = result.getContext('2d');
    const bitmap = ctx.createImageData(width, height);
    for (let i = 0, p = 0; i < ink.length; i++, p += 4) {
      bitmap.data[p] = bitmap.data[p + 1] = bitmap.data[p + 2] = 255 - ink[i];
      bitmap.data[p + 3] = 255;
    }
    ctx.putImageData(bitmap, 0, 0);
    return result;
  }

  function reader(worker, source) {
    // Recognises one region and returns words in source coordinates.
    return async (x, y, width, height, { mode, zoom = 2, whitelist = '' }) => {
      x = Math.max(0, Math.floor(x)); y = Math.max(0, Math.floor(y));
      width = Math.min(source.width - x, Math.ceil(width)); height = Math.min(source.height - y, Math.ceil(height));
      if (width < 4 || height < 4) return [];
      const scale = Math.min(zoom, Math.sqrt(9_000_000 / (width * height)), 8000 / width);
      const margin = 16;
      const tile = canvas(width * scale + margin * 2, height * scale + margin * 2);
      context(tile).drawImage(source, x, y, width, height, margin, margin, width * scale, height * scale);
      await worker.setParameters({ tessedit_pageseg_mode: mode, tessedit_char_whitelist: whitelist });
      const { data } = await worker.recognize(tile, {}, { blocks: true });
      return (data.blocks || []).flatMap(block => block.paragraphs).flatMap(part => part.lines).flatMap(line => line.words)
        .map(word => ({
          text: word.text.trim(),
          x0: (word.bbox.x0 - margin) / scale + x, x1: (word.bbox.x1 - margin) / scale + x,
          y0: (word.bbox.y0 - margin) / scale + y, y1: (word.bbox.y1 - margin) / scale + y,
        })).filter(word => word.text);
    };
  }

  async function findDates(read, page, PSM) {
    const bands = textBands(page);
    const attempt = async (y0, y1, mode) => {
      const words = await read(0, y0, page.width, y1 - y0, { mode, zoom: Math.min(4, Math.max(1.5, 48 / Math.max(8, Math.min(40, y1 - y0)))) });
      return groupRows(words).map(row => fitDays(row.words, page.width)).filter(Boolean).sort((a, b) => b.days.size - a.days.size)[0] || null;
    };
    let best = null;
    const better = fit => { if (fit && (!best || fit.days.size > best.days.size)) best = fit; };
    for (const band of bands.filter(item => item.words >= 15 && item.y1 - item.y0 < page.width / 14).slice(0, 5)) {
      const pad = Math.max(3, Math.round((band.y1 - band.y0) * .3));
      better(await attempt(band.y0 - pad, band.y1 + pad, PSM.SINGLE_LINE));
      if (best?.days.size >= 24) return best;
      better(await attempt(band.y0 - pad, band.y1 + pad, PSM.SPARSE_TEXT));
      if (best?.days.size >= 20) return best;
    }
    if (best) return best;
    // Rows that touch each other (photos, tight spacing) are read as overlapping blocks instead.
    const step = Math.min(page.height, Math.round(page.width * .2));
    for (let y = 0; y < page.height; y += Math.round(step * .8)) {
      better(await attempt(y, Math.min(page.height, y + step), PSM.SPARSE_TEXT));
      if (best) return best;
    }
    return null;
  }

  async function confirmLastDay(read, page, fit, expected, PSM) {
    let last = Math.max(...fit.days);
    for (let day = last + 1; day <= 31; day++) {
      const left = fit.offset + fit.pitch * (day - .5);
      if (left + fit.pitch * .8 > page.width) break;
      const height = fit.y1 - fit.y0;
      let found = false;
      for (const mode of [PSM.SINGLE_WORD, PSM.SINGLE_LINE]) {
        const words = await read(left + 1, fit.y0 - height * .3, fit.pitch - 2, height * 1.6, { mode, zoom: Math.max(2, 44 / height), whitelist: '0123456789' });
        if (words.map(word => word.text).join('') === String(day)) { found = true; break; }
      }
      if (found) last = day;
      else if (day >= expected) break;
    }
    return last;
  }

  function segmentImages(original, scale, grid, zoom) {
    const { edges, days, header, row, name } = grid;
    const segments = [];
    const headerHeight = header.bottom - header.top, rowHeight = row.bottom - row.top;
    const nameWidth = name.x1 - name.x0;
    for (let start = 1; start <= 21; start += 10) {
      const end = start === 21 ? days : start + 9;
      const width = edges[end] - edges[start - 1];
      const total = nameWidth + 12 + width;
      const image = canvas(total * zoom, (headerHeight + rowHeight) * zoom);
      const ctx = context(image);
      const draw = (x, y, w, h, dx, dy) => ctx.drawImage(original, x / scale, y / scale, w / scale, h / scale, dx * zoom, dy * zoom, w * zoom, h * zoom);
      draw(edges[start - 1], header.top, width, headerHeight, nameWidth + 12, 0);
      draw(name.x0, row.top, nameWidth, rowHeight, 0, headerHeight);
      draw(edges[start - 1], row.top, width, rowHeight, nameWidth + 12, headerHeight);
      const cells = [];
      for (let day = start; day <= end; day++) {
        cells.push({ day, x: (nameWidth + 12 + edges[day - 1] - edges[start - 1]) / total, w: (edges[day] - edges[day - 1]) / total });
      }
      segments.push({ start, end, data: image.toDataURL('image/png').split(',')[1], cells });
    }
    return segments;
  }

  function renderSegments(original, scale, grid) {
    // Aim for about 64 px per date column, then shrink if a noisy photo makes the PNGs too large.
    let zoom = Math.min(3, Math.max(.5, 64 / ((grid.edges.at(-1) - grid.edges[0]) / grid.days)));
    for (;;) {
      const segments = segmentImages(original, scale, grid, zoom);
      if (segments.reduce((sum, part) => sum + part.data.length, 0) <= MAX_SEGMENT_BYTES || zoom < .6) return segments;
      zoom *= .8;
    }
  }

  function candidateRows(original, scale, page, rows, right, spacing) {
    return rows
      .map(row => ({ row, text: row.words.filter(word => /\p{L}{2,}/u.test(word.text)).map(word => word.text).join(' ') }))
      .filter(item => item.text && !/^(NAME|START|END|姓名)$/i.test(item.text.trim()))
      .slice(0, 60)
      .map(({ row, text }) => {
        const height = Math.max((row.y1 - row.y0) * 1.6, Math.min(spacing || Infinity, (row.y1 - row.y0) * 2.2));
        const zoom = Math.min(2, 34 / height);
        const image = canvas(right * zoom, height * zoom);
        context(image).drawImage(original, 0, (row.center - height / 2) / scale, right / scale, height / scale, 0, 0, image.width, image.height);
        return { label: text, row: row.center / page.height, image: image.toDataURL('image/jpeg', .8) };
      });
  }

  // manual: { first: {x, y}, last: {x, y} } — taps on the first and last date, as fractions of the image.
  async function prepare(source, employee, { selectedRow = null, manual = null, expectedDays = 31, signal, onProgress = () => {} } = {}) {
    const original = new Image();
    original.src = source;
    await original.decode();
    if (original.naturalWidth < 600 || original.naturalHeight < 100) {
      throw new Error(`圖片只有 ${original.naturalWidth} × ${original.naturalHeight} 像素，字太小無法辨識。請改用原始截圖。`);
    }
    const scale = Math.min(1, MAX_WORK_WIDTH / original.naturalWidth, Math.sqrt(MAX_WORK_PIXELS / (original.naturalWidth * original.naturalHeight)));
    const work = canvas(original.naturalWidth * scale, original.naturalHeight * scale);
    const workContext = context(work);
    workContext.drawImage(original, 0, 0, work.width, work.height);
    const page = flatten(workContext.getImageData(0, 0, work.width, work.height).data, work.width, work.height);
    const clean = renderInk(page);

    onProgress('正在載入文字辨識（首次約需數秒）…');
    const Tesseract = await loadEngine();
    signal?.throwIfAborted();
    const chinese = /\p{Script=Han}/u.test(employee);
    const worker = await Tesseract.createWorker('eng', 1, {
      workerPath: new URL('worker.min.js', assets).href,
      corePath: new URL('core/', assets).href,
      langPath: new URL('lang/', assets).href,
      workerBlobURL: false,
    });
    // Recognition cannot be interrupted from outside, so a timeout ends the worker and the wait together.
    let stop;
    const aborted = new Promise((_, reject) => {
      stop = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      signal?.addEventListener('abort', stop, { once: true });
    });
    aborted.catch(() => {});
    try {
      return await Promise.race([aborted, locate()]);
    } finally {
      signal?.removeEventListener('abort', stop);
      await worker.terminate();
    }

    // The title may be far larger than the table text, so every line above it is read at its own size.
    async function findPeriod(read, header, left, textHeight, size = 40) {
      const { PSM } = Tesseract;
      const lines = textBands(page).filter(band => band.y1 <= header.top + 2 && band.y0 > header.top - textHeight * 12).slice(-5);
      const text = [];
      for (const band of lines) {
        const height = band.y1 - band.y0, pad = Math.max(3, height * .3);
        const words = await read(0, band.y0 - pad, page.width, height + pad * 2, { mode: PSM.SINGLE_LINE, zoom: Math.max(.3, Math.min(4, size / height)) });
        text.push(words.map(word => word.text).join(' '));
      }
      const corner = await read(0, header.top, left, header.bottom - header.top, { mode: PSM.SPARSE_TEXT, zoom: Math.min(4, size / textHeight) });
      text.push(corner.map(word => word.text).join(' '));
      return readPeriod(text.join('\n'));
    }

    async function locate() {
      signal?.throwIfAborted();
      const { PSM } = Tesseract;
      const read = reader(worker, clean);

      onProgress('正在找出日期欄…');
      let fit, days;
      if (manual) {
        const first = manual.first.x * page.width, last = manual.last.x * page.width;
        days = expectedDays;
        const pitch = (last - first) / (days - 1);
        if (!(pitch >= 8)) throw positionError('「1 號」要在「最後一天」的左邊，請重新點選。');
        const y = (manual.first.y + manual.last.y) / 2 * page.height, half = Math.min(pitch * .35, 16);
        fit = { pitch, offset: first - pitch, y0: y - half, y1: y + half };
      } else {
        fit = await findDates(read, page, PSM);
        if (!fit) throw positionError('這張圖上找不到 1 號到月底的日期列。');
        days = await confirmLastDay(read, page, fit, expectedDays, PSM);
        if (days < 28) throw positionError(`日期只讀到 ${days} 號，圖片右側可能被裁掉了。`);
      }

      const textHeight = fit.y1 - fit.y0;
      const headerCenter = (fit.y0 + fit.y1) / 2;
      const spanLeft = Math.max(0, fit.offset + fit.pitch * .5), spanRight = Math.min(page.width, fit.offset + fit.pitch * (days + .5));
      const header = rowBounds(page, headerCenter, textHeight, 0, spanLeft, spanRight);
      const edges = dayEdges(page, fit, days, header.top, Math.min(page.height, header.bottom + textHeight * 14));

      onProgress('正在找出你的姓名列…');
      // Loaded together, the English model overrides Chinese words with Latin look-alikes.
      if (chinese) await worker.reinitialize('chi_tra', 1);
      const nameWords = await read(0, header.bottom, edges[0], page.height - header.bottom, { mode: PSM.SPARSE_TEXT, zoom: Math.max(1.5, Math.min(3, 34 / textHeight)) });
      const rows = groupRows(nameWords).filter(row => row.center > header.bottom);
      const centers = rows.map(row => row.center);
      const spacing = median(centers.slice(1).map((center, i) => center - centers[i]).filter(gap => gap > textHeight * .9));
      const candidates = () => candidateRows(original, scale, page, rows, edges[0], spacing);

      let match, center;
      if (selectedRow == null) {
        match = matchEmployee(rows, employee);
        if (!match) throw positionError(`姓名欄裡找不到「${employee}」，請選出你的那一列。`, { needsRow: true, candidates: candidates() });
        center = (match.y0 + match.y1) / 2;
      } else {
        center = selectedRow * page.height;
        if (center <= header.bottom) throw positionError('選到的位置在日期列上方，請點自己的姓名那一列。', { needsRow: true, candidates: candidates() });
        const near = rows.find(row => Math.abs(row.center - center) < Math.max(textHeight * .8, (spacing || 0) * .45));
        if (near) center = near.center;
        match = near && matchEmployee([near], employee);
      }
      const row = rowBounds(page, center, textHeight, spacing, spanLeft, spanRight);
      const name = match ? { x0: Math.max(0, match.x0 - 5), x1: Math.min(edges[0], match.x1 + 7) } : { x0: 0, x1: Math.max(1, edges[0]) };

      let period = await findPeriod(reader(worker, work), header, edges[0], textHeight);
      if (!period.month || chinese) {
        // A lone digit before 月 is easily misread, so several sizes are read and only a repeated answer counts.
        if (!chinese) await worker.reinitialize('chi_tra', 1);
        const reads = [period];
        for (const size of [18, 24, 30, 36]) reads.push(await findPeriod(reader(worker, work), header, edges[0], textHeight, size));
        period = agreedPeriod(reads, days);
      }

      const grid = { edges, days, header, row, name };
      return {
        segments: renderSegments(original, scale, grid), days, ...period,
        matchedName: match?.label ?? null, nameIsExact: match?.exact ?? false,
        grid: {
          edges: edges.map(x => x / page.width), row: [row.top / page.height, row.bottom / page.height],
          header: [header.top / page.height, header.bottom / page.height],
        },
      };
    }
  }

  window.ScheduleCrop = { prepare, normalizedName, core: { foldName, groupRows, fitDays, matchEmployee, readPeriod, agreedPeriod, flatten, textBands, rowBounds, dayEdges } };
})();
