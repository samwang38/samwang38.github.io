/* Local OCR and cropping for the horizontal Elis roster. */
(() => {
  const assets = new URL('./ocr/', document.currentScript.src);
  let engine;

  function loadEngine() {
    if (!engine) {
      engine = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = new URL('tesseract.min.js', assets);
        script.onload = () => resolve(window.Tesseract);
        script.onerror = () => {
          engine = undefined;
          script.remove();
          reject(new Error('無法載入本機文字辨識。請從支援 Sonnet 的班表伺服器開啟此頁。'));
        };
        document.head.append(script);
      });
    }
    return engine;
  }

  function canvas(width, height) {
    if (width < 1 || height < 1) throw new Error('班表裁切區域無效。');
    const result = document.createElement('canvas');
    result.width = Math.round(width);
    result.height = Math.round(height);
    return result;
  }

  function crop(image, x, y, width, height, scale = 1) {
    const result = canvas(width * scale, height * scale);
    result.getContext('2d').drawImage(image, x, y, width, height, 0, 0, result.width, result.height);
    return result;
  }

  function normalizedName(value) {
    return value.normalize('NFKC').toUpperCase().replace(/\s+/g, '');
  }

  function median(values) {
    values.sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  }

  function peak(score, start, end, limit) {
    const first = Math.max(2, Math.round(start));
    const last = Math.min(limit - 2, Math.round(end));
    if (last <= first) throw new Error('班表格線不完整，請使用保留完整表格的截圖。');
    let index = first;
    let best = score(first);
    for (let i = first + 1; i < last; i++) {
      const value = score(i);
      if (value > best) { index = i; best = value; }
    }
    return { index, score: best };
  }

  async function recognize(worker, image, mode, whitelist = '') {
    await worker.setParameters({ tessedit_pageseg_mode: mode, tessedit_char_whitelist: whitelist });
    const { data } = await worker.recognize(image, {}, { blocks: true });
    return (data.blocks || []).flatMap(block => block.paragraphs.flatMap(part => part.lines));
  }

  function translatedBox(box, scale, x = 0, y = 0) {
    return { x0: box.x0 / scale + x, x1: box.x1 / scale + x, y0: box.y0 / scale + y, y1: box.y1 / scale + y };
  }

  function pickEmployee(lines, employee) {
    const target = normalizedName(employee);
    const matches = lines.filter(line => normalizedName(line.text.replace(/^\s*[@\d]+[.、\s]+/u, '')) === target);
    if (matches.length !== 1) {
      const error = new Error(matches.length ? '找到多列同名員工，請在班表原圖點選正確的一列。' : '找不到指定姓名，請核對個人設定，或在班表原圖點選正確的一列。');
      error.selectRow = true;
      throw error;
    }
    return translatedBox(matches[0].bbox, 2);
  }

  function locateGrid(image, start, end, employee, selectedRow) {
    const { width, height } = image;
    const pixels = image.getContext('2d').getImageData(0, 0, width, height).data;
    const gray = (x, y) => {
      const index = (y * width + x) * 4;
      return (pixels[index] * 299 + pixels[index + 1] * 587 + pixels[index + 2] * 114) / 1000;
    };
    const scale = Math.max(start.y1 - start.y0, end.y1 - end.y0);
    const sampleY = Math.round(Math.max(start.y0, end.y0) + 2.1 * scale);
    const sampleHeight = Math.max(10, Math.round(2.7 * scale));
    const column = x => median(Array.from({ length: sampleHeight }, (_, n) => {
      const y = sampleY + n;
      return (gray(x - 2, y) + gray(x + 2, y)) / 2 - gray(x, y);
    }));
    const left = peak(column, start.x1, start.x1 + start.x1 - start.x0, width);
    const right = peak(column, end.x0 - (end.x1 - end.x0), end.x0, width);
    if (left.score < 15 || right.score < 15 || right.index - left.index < width * .4) {
      throw new Error('找不到完整的日期欄。請使用含 START、END 與全部日期的橫向班表。');
    }
    const options = [28, 29, 30, 31].map(count => {
      const edges = Array.from({ length: count + 1 }, (_, i) => Math.round(left.index + (right.index - left.index) * i / count));
      const support = edges.slice(1, -1).filter(x => Math.max(column(x - 1), column(x), column(x + 1)) >= 10).length;
      return { count, edges, support };
    }).sort((a, b) => b.support - a.support);
    const { count, edges, support } = options[0];
    if (support < (count - 1) * .7 || support - options[1].support < 4) throw new Error('日期格線對不齊，請換用較清楚的班表截圖。');

    const row = y => {
      const values = [];
      for (let x = left.index + 6; x < right.index - 6; x += 2) {
        values.push((gray(x, y - 2) + gray(x, y + 2)) / 2 - gray(x, y));
      }
      return median(values);
    };
    const titleY = Math.min(start.y0, end.y0);
    const headerTop = peak(row, titleY - 1.5 * scale, titleY + scale / 4, height).index;
    const numberEnd = peak(row, headerTop + .75 * scale, headerTop + 1.65 * scale, height).index;
    const headerEnd = peak(row, headerTop + 2 * scale, headerTop + 3.7 * scale, height).index;
    const center = selectedRow == null ? (employee.y0 + employee.y1) / 2 : selectedRow * height;
    const radius = Math.max(scale * 1.5, employee ? (employee.y1 - employee.y0) * 1.1 : 0);
    const top = peak(row, center - radius, center, height);
    const bottom = peak(row, center, center + radius, height);
    if (center <= headerEnd || top.score < 8 || bottom.score < 8 || bottom.index - top.index > scale * 2.4 || bottom.index - top.index < scale * .7) {
      const error = new Error('無法安全定位姓名列的上下格線，請在原圖點選該列的中央。');
      error.selectRow = true;
      throw error;
    }
    return { edges, count, headerTop, numberEnd, headerEnd, top: top.index, bottom: bottom.index };
  }

  function digitTile(image, left, right, top, bottom, threshold) {
    const glyph = crop(image, left + 2, top + 1, right - left - 4, bottom - top - 1, 5);
    const tile = canvas(glyph.width + 28, glyph.height + 28);
    const ctx = tile.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, tile.width, tile.height);
    ctx.drawImage(glyph, 14, 14);
    const bitmap = ctx.getImageData(0, 0, tile.width, tile.height);
    for (let i = 0; i < bitmap.data.length; i += 4) {
      const level = bitmap.data[i] * .299 + bitmap.data[i + 1] * .587 + bitmap.data[i + 2] * .114 < threshold ? 0 : 255;
      bitmap.data[i] = bitmap.data[i + 1] = bitmap.data[i + 2] = level;
    }
    ctx.putImageData(bitmap, 0, 0);
    return tile;
  }

  function renderSegments(original, scale, grid, employee) {
    const segments = [];
    const { edges, count, headerTop, headerEnd, top, bottom } = grid;
    const nameX = Math.max(0, Math.floor(employee?.x0 ?? edges[0] * .22) - 3);
    const nameWidth = Math.min(edges[0] - nameX, Math.ceil((employee?.x1 ?? edges[0] * .63) - nameX) + 9);
    for (let start = 1; start <= count; start += 10) {
      const end = count - start <= 10 ? count : start + 9;
      const width = edges[end] - edges[start - 1];
      const headerHeight = headerEnd - headerTop + 1;
      const rowHeight = bottom - top + 1;
      const image = canvas((nameWidth + 12 + width) * 3, (headerHeight + rowHeight) * 3);
      const ctx = image.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, image.width, image.height);
      const draw = (x, y, w, h, dx, dy) => ctx.drawImage(original, x / scale, y / scale, w / scale, h / scale, dx * 3, dy * 3, w * 3, h * 3);
      draw(edges[start - 1], headerTop, width, headerHeight, nameWidth + 12, 0);
      draw(nameX, top, nameWidth, rowHeight, 0, headerHeight);
      draw(edges[start - 1], top, width, rowHeight, nameWidth + 12, headerHeight);
      segments.push({ start, end, data: image.toDataURL('image/png').split(',')[1] });
      if (end === count) break;
    }
    return segments;
  }

  async function prepare(source, employee, { selectedRow, signal } = {}) {
    const original = new Image();
    original.src = source;
    await original.decode();
    if (original.width < 650 || original.height < 180 || original.width <= original.height) {
      throw new Error('請使用清晰的橫向班表原圖。');
    }
    const scale = Math.min(1, 1600 / original.width);
    const image = crop(original, 0, 0, original.width, original.height, scale);
    const { width, height } = image;
    const Tesseract = await loadEngine();
    signal?.throwIfAborted();
    const worker = await Tesseract.createWorker(/\p{Script=Han}/u.test(employee) ? ['eng', 'chi_tra'] : 'eng', 1, {
      workerPath: new URL('worker.min.js', assets).href,
      corePath: new URL('core/', assets).href,
      langPath: new URL('lang/', assets).href,
      workerBlobURL: false,
    });
    const { PSM } = Tesseract;
    try {
      let nameBox;
      if (selectedRow == null) {
        const roster = await recognize(worker, crop(image, 0, 0, width * .245, height, 2), PSM.SPARSE_TEXT);
        nameBox = pickEmployee(roster, employee);
      }
      const header = await recognize(worker, crop(image, 0, 0, width, height * .16, 2), PSM.SPARSE_TEXT);
      const end = header.flatMap(line => line.words).find(word => word.text.trim().toUpperCase() === 'END');
      const sx = Math.round(width * .19);
      const sy = Math.round(height * .047);
      const lead = await recognize(worker, crop(image, sx, sy, width * .065, height * .039, 4), PSM.SINGLE_LINE, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      const start = lead.flatMap(line => line.words).find(word => word.text.trim().toUpperCase() === 'START');
      if (!start || !end) throw new Error('找不到 START 和 END 日期邊界。請使用完整的橫向 Elis 班表。');
      const grid = locateGrid(image, translatedBox(start.bbox, 4, sx, sy), translatedBox(end.bbox, 2), nameBox, selectedRow);
      const uncertain = [];
      for (let day = 1; day <= grid.count; day++) {
        signal?.throwIfAborted();
        const readDigit = async (mode, threshold) => (await recognize(worker, digitTile(image, grid.edges[day - 1], grid.edges[day], grid.headerTop, grid.numberEnd, threshold), mode, '0123456789')).map(line => line.text.trim()).join('');
        const expected = String(day);
        if (await readDigit(PSM.SINGLE_LINE, 185) === expected || await readDigit(PSM.SINGLE_WORD, 155) === expected || await readDigit(PSM.SINGLE_LINE, 155) === expected) continue;
        uncertain.push(day);
      }
      if (uncertain.length) throw new Error(`無法確認第 ${uncertain.join('、')} 日的日期欄，請換用較清楚的班表原圖。`);
      const monthNames = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
      const title = header.filter(line => line.bbox.x1 / 2 < sx).map(line => line.text).join(' ').toUpperCase();
      const months = monthNames.map((name, index) => new RegExp(`\\b${name}\\b`).test(title) ? index + 1 : null).filter(Boolean);
      const years = [...new Set(title.match(/\b20\d{2}\b/g) || [])];
      return { segments: renderSegments(original, scale, grid, nameBox), days: grid.count, month: months.length === 1 ? months[0] : null, year: years.length === 1 ? Number(years[0]) : null };
    } finally {
      await worker.terminate();
    }
  }

  window.ScheduleCrop = { prepare, normalizedName };
})();
