// inject.js — Chrome extension
// File operations (.arrows / .json) — in Files panel
// Snapshots — in Snapshots panel
// Quick navigation — in 🧭 panel (implemented in navigation.js)
// Large maps (4 quadrants) — implemented in quadrants.js
// Ctrl+V: supports v0 (.arrows), Steam v4 and Steam v5 (.json with zlib)

(function() {
    'use strict';

    // ---- Auto-load external modules ----
    (function() {
        try {
            const curScript = document.currentScript;
            if (curScript && curScript.src && !window.__navModuleLoaded) {
                window.__navModuleLoaded = true;
                const base = curScript.src.replace(/[^/]+$/, '');
                const loadModule = (name) => new Promise(resolve => {
                    const s = document.createElement('script');
                    s.src = base + name;
                    s.onload = function() { this.remove(); resolve(); };
                    s.onerror = function() {
                        this.remove();
                        console.warn(t('[inject.js] failed to load ' + name,
                                       '[inject.js] failed to load ' + name));
                        resolve();
                    };
                    (document.head || document.documentElement).appendChild(s);
                });
                // Сначала квадранты (они перехватывают открытие/сохранение),
                // затем панель быстрого перехода.
                loadModule('quadrants.js').then(() => loadModule('navigation.js'));
            }
        } catch (e) {
            console.warn(t('[inject.js] module load error:',
                           '[inject.js] module load error:'), e);
        }
    })();

    // ---- Localization ----
    function getLanguage() {
        const storedLang = localStorage.getItem('lang');
        if (storedLang) return storedLang.startsWith('ru') ? 'ru' : 'en';
        const htmlLang = document.documentElement.lang;
        if (htmlLang && htmlLang.startsWith('ru')) return 'ru';
        const navLang = navigator.language || 'en';
        return navLang.startsWith('ru') ? 'ru' : 'en';
    }
    function t(ru, en) { return getLanguage() === 'ru' ? ru : en; }

    const CELL_SIZE = 256;

    // ---- Utils ----
    function u8ToBase64(u8) {
        let s = '';
        for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
        return btoa(s);
    }
    function base64ToU8(b64) {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8;
    }
    async function zlibCompress(u8) {
        const buf = await new Response(
            new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate'))
        ).arrayBuffer();
        return new Uint8Array(buf);
    }

    // ============================================================
    // Decompressor: native DecompressionStream, then JS inflate fallback
    // ============================================================

    function BitReader(data) {
        this.data = data;
        this.pos = 0;
        this.bitBuf = 0;
        this.bitCnt = 0;
        this.consumedBits = 0;
    }
    BitReader.prototype.read = function(n) {
        while (this.bitCnt < n) {
            const b = this.pos < this.data.length ? this.data[this.pos++] : 0;
            this.bitBuf |= b << this.bitCnt;
            this.bitCnt += 8;
        }
        const v = this.bitBuf & ((1 << n) - 1);
        this.bitBuf >>>= n;
        this.bitCnt -= n;
        this.consumedBits += n;
        return v;
    };
    BitReader.prototype.align = function() {
        const rem = this.consumedBits & 7;
        if (rem) this.read(8 - rem);
    };

    function buildHuff(lengths) {
        const MAXBITS = 15;
        const count = new Int32Array(MAXBITS + 1);
        for (let i = 0; i < lengths.length; i++) count[lengths[i]]++;
        count[0] = 0;
        const offset = new Int32Array(MAXBITS + 2);
        for (let i = 1; i <= MAXBITS; i++) offset[i + 1] = offset[i] + count[i];
        const symbols = new Int32Array(lengths.length);
        for (let i = 0; i < lengths.length; i++) {
            if (lengths[i] > 0) symbols[offset[lengths[i]]++] = i;
        }
        return { count: count, symbols: symbols };
    }

    function decodeHuff(br, huff) {
        let code = 0, first = 0, index = 0;
        for (let len = 1; len <= 15; len++) {
            code |= br.read(1);
            const c = huff.count[len];
            if (code - c < first) return huff.symbols[index + (code - first)];
            index += c;
            first = (first + c) << 1;
            code <<= 1;
        }
        throw new Error('Bad Huffman code');
    }

    const LEN_BASE  = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,
                       67,83,99,115,131,163,195,227,258];
    const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,
                       4,4,4,4,5,5,5,5,0];
    const DIST_BASE  = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,
                        513,769,1025,1537,2049,3073,4097,6145,8193,12289,
                        16385,24577];
    const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,
                        9,9,10,10,11,11,12,12,13,13];

    let FIXED_LIT = null, FIXED_DIST = null;
    function buildFixed() {
        if (FIXED_LIT) return;
        const litLens = new Uint8Array(288);
        for (let i = 0; i < 144; i++) litLens[i] = 8;
        for (let i = 144; i < 256; i++) litLens[i] = 9;
        for (let i = 256; i < 280; i++) litLens[i] = 7;
        for (let i = 280; i < 288; i++) litLens[i] = 8;
        FIXED_LIT = buildHuff(litLens);
        const distLens = new Uint8Array(30);
        for (let i = 0; i < 30; i++) distLens[i] = 5;
        FIXED_DIST = buildHuff(distLens);
    }

    function inflateRaw(data) {
        const br = new BitReader(data);
        let out = new Uint8Array(65536);
        let op = 0;

        function push(b) {
            if (op >= out.length) {
                const n2 = new Uint8Array(out.length * 2);
                n2.set(out);
                out = n2;
            }
            out[op++] = b;
        }

        let finalBlock = 0;
        while (!finalBlock) {
            finalBlock = br.read(1);
            const type = br.read(2);

            if (type === 0) {
                br.align();
                const len = br.read(8) | (br.read(8) << 8);
                br.read(16);
                for (let i = 0; i < len; i++) push(br.read(8));
                continue;
            }

            let litHuff, distHuff;
            if (type === 1) {
                buildFixed();
                litHuff = FIXED_LIT;
                distHuff = FIXED_DIST;
            } else if (type === 2) {
                const hlit = br.read(5) + 257;
                const hdist = br.read(5) + 1;
                const hclen = br.read(4) + 4;
                const order = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
                const clLens = new Uint8Array(19);
                for (let i = 0; i < hclen; i++) clLens[order[i]] = br.read(3);
                const clHuff = buildHuff(clLens);
                const lens = new Uint8Array(hlit + hdist);
                let i = 0;
                while (i < hlit + hdist) {
                    const sym = decodeHuff(br, clHuff);
                    if (sym < 16) {
                        lens[i++] = sym;
                    } else if (sym === 16) {
                        const prev = lens[i - 1];
                        const rep = 3 + br.read(2);
                        for (let r = 0; r < rep; r++) lens[i++] = prev;
                    } else if (sym === 17) {
                        const rep = 3 + br.read(3);
                        for (let r = 0; r < rep; r++) lens[i++] = 0;
                    } else {
                        const rep = 11 + br.read(7);
                        for (let r = 0; r < rep; r++) lens[i++] = 0;
                    }
                }
                litHuff = buildHuff(lens.subarray(0, hlit));
                distHuff = buildHuff(lens.subarray(hlit, hlit + hdist));
            } else {
                throw new Error('Invalid DEFLATE block type: ' + type);
            }

            for (;;) {
                const sym = decodeHuff(br, litHuff);
                if (sym < 256) {
                    push(sym);
                } else if (sym === 256) {
                    break;
                } else {
                    const li = sym - 257;
                    if (li >= 29) throw new Error('Bad length code: ' + sym);
                    const len = LEN_BASE[li] + (LEN_EXTRA[li] ? br.read(LEN_EXTRA[li]) : 0);
                    const dsym = decodeHuff(br, distHuff);
                    if (dsym >= 30) throw new Error('Bad distance code: ' + dsym);
                    const dist = DIST_BASE[dsym] + (DIST_EXTRA[dsym] ? br.read(DIST_EXTRA[dsym]) : 0);
                    if (dist > op) throw new Error('Distance too far back: ' + dist + ' > ' + op);
                    for (let k = 0; k < len; k++) push(out[op - dist]);
                }
            }
        }

        return out.subarray(0, op);
    }

    function inflateZlibJS(data) {
        if (data.length < 2) throw new Error('Data too short');
        const cmf = data[0], flg = data[1];
        const isZlib = (cmf & 0x0F) === 8 && ((cmf << 8) | flg) % 31 === 0;
        const start = isZlib ? 2 : 0;
        return inflateRaw(data.subarray(start));
    }

    async function streamDecompress(input, format) {
        const ds = new DecompressionStream(format);
        const writer = ds.writable.getWriter();
        const reader = ds.readable.getReader();

        (async () => {
            try {
                await writer.write(input);
                await writer.close();
            } catch (e) { /* reader will report */ }
        })();

        const chunks = [];
        let total = 0;
        for (;;) {
            const r = await reader.read();
            if (r.done) break;
            if (r.value && r.value.length) {
                chunks.push(r.value);
                total += r.value.length;
            }
        }
        const out = new Uint8Array(total);
        let pos = 0;
        for (const c of chunks) { out.set(c, pos); pos += c.length; }
        return out;
    }

    async function zlibDecompress(u8) {
        const input = new Uint8Array(u8);
        if (input.length < 6) throw new Error('Decompress: data too short');

        try {
            const out = await streamDecompress(input, 'deflate');
            console.log('[inject.js] inflate: native OK,', out.length, 'bytes');
            return out;
        } catch (e1) {
            console.debug('[inject.js] inflate: native failed —', (e1 && e1.message) || e1);
        }

        try {
            const out = inflateZlibJS(input);
            console.log('[inject.js] inflate: JS fallback OK,', out.length, 'bytes');
            return out;
        } catch (e2) {
            console.warn('[inject.js] inflate: JS fallback failed —', (e2 && e2.message) || e2);
        }

        throw new Error('Decompression failed');
    }

    // ============================================================
    // v0 -> v2 (our .json save format, layout v4)
    // ============================================================
    function convertV0ToV2(v0) {
        if ((v0[0] | (v0[1] << 8)) !== 0) throw new Error('Expected v0');
        const chunkCount = v0[2] | (v0[3] << 8);
        const chunksBytes = [];
        let pos = 4;

        for (let c = 0; c < chunkCount; c++) {
            const xLo = v0[pos], xHi = v0[pos + 1]; pos += 2;
            const yLo = v0[pos], yHi = v0[pos + 1]; pos += 2;

            const typesCount = v0[pos] + 1; pos += 1;
            const types = [];
            for (let tt = 0; tt < typesCount; tt++) {
                const type = v0[pos]; pos += 1;
                const count = v0[pos] + 1; pos += 1;
                const cells = [];
                for (let i = 0; i < count; i++) {
                    cells.push([v0[pos], v0[pos + 1]]);
                    pos += 2;
                }
                types.push({ type, cells });
            }
            types.sort((a, b) => a.type - b.type);

            const cb = [];
            cb.push(xLo, xHi, yLo, yHi);
            cb.push(types.length - 1);
            for (const tp of types) {
                cb.push(tp.type);
                cb.push(tp.cells.length - 1);
                for (const cell of tp.cells) {
                    cb.push(cell[0]);
                    cb.push((cell[1] & 0x07) << 1);
                }
            }
            chunksBytes.push(new Uint8Array(cb));
        }

        const totalBytes = chunksBytes.reduce((s, c) => s + c.length, 0);
        const result = new Uint8Array(2 + totalBytes);
        result[0] = chunkCount & 0xFF;
        result[1] = (chunkCount >> 8) & 0xFF;
        let offset = 2;
        for (const cb of chunksBytes) { result.set(cb, offset); offset += cb.length; }
        return result;
    }

    // ============================================================
    // Steam v4 / v5 body -> v0
    // ============================================================
    function convertSteamToV0(bodyBytes, version) {
        if (version !== 4 && version !== 5) {
            throw new Error('Unsupported Steam version: ' + version);
        }

        if (bodyBytes.length < 2) throw new Error('Body too short');
        const chunkCount = bodyBytes[0] | (bodyBytes[1] << 8);
        let pos = 2;
        const chunks = [];

        for (let c = 0; c < chunkCount; c++) {
            if (pos + 4 > bodyBytes.length) break;
            const xLo = bodyBytes[pos], xHi = bodyBytes[pos + 1]; pos += 2;
            const yLo = bodyBytes[pos], yHi = bodyBytes[pos + 1]; pos += 2;

            if (pos >= bodyBytes.length) break;
            const typesCount = bodyBytes[pos] + 1; pos += 1;
            const types = [];

            for (let tt = 0; tt < typesCount; tt++) {
                if (pos + 2 > bodyBytes.length) break;
                let type = bodyBytes[pos]; pos += 1;
                const count = bodyBytes[pos] + 1; pos += 1;

                if (type < 0) type = 0;
                if (type > 26) type = 26;

                const cells = [];
                for (let i = 0; i < count; i++) {
                    if (pos + 2 > bodyBytes.length) break;
                    const position = bodyBytes[pos]; pos += 1;
                    const flags = bodyBytes[pos]; pos += 1;

                    let rotation, flipped, hasData, extra;
                    if (version === 4) {
                        hasData = !!(flags & 1);
                        rotation = (flags >> 1) & 3;
                        flipped = !!(flags & 8);
                        extra = flags >> 4;
                    } else {
                        hasData = !!(flags & 8);
                        rotation = flags & 3;
                        flipped = !!(flags & 4);
                        extra = flags >> 4;
                    }

                    let data = 0;
                    if (hasData) {
                        if (pos + 2 > bodyBytes.length) break;
                        data = bodyBytes[pos] | (bodyBytes[pos + 1] << 8);
                        pos += 2;
                    }

                    if (type === 33 && (extra & 1)) {
                        pos += data;
                    }

                    cells.push([position, rotation | (flipped ? 4 : 0)]);
                }

                if (cells.length > 0) types.push({ type, cells });
            }

            if (types.length > 0) chunks.push({ xLo, xHi, yLo, yHi, types });
        }

        const out = [];
        out.push(0, 0);
        out.push(chunks.length & 0xFF, (chunks.length >> 8) & 0xFF);
        for (const chunk of chunks) {
            out.push(chunk.xLo, chunk.xHi, chunk.yLo, chunk.yHi);
            out.push(chunk.types.length - 1);
            for (const tp of chunk.types) {
                out.push(tp.type);
                out.push(tp.cells.length - 1);
                for (const [p, s] of tp.cells) {
                    out.push(p);
                    out.push(s);
                }
            }
        }
        return new Uint8Array(out);
    }

    // ============================================================
    // v0 -> Map<"x,y", {type, rotation, flipped}>
    // ============================================================
    function parseV0ToCells(bytes) {
        const cells = new Map();
        if (bytes.length < 4) return cells;
        if ((bytes[0] | (bytes[1] << 8)) !== 0) throw new Error('Not v0');
        const chunkCount = bytes[2] | (bytes[3] << 8);
        let pos = 4;
        for (let c = 0; c < chunkCount; c++) {
            if (pos + 4 > bytes.length) break;
            const xLo = bytes[pos], xHi = bytes[pos + 1]; pos += 2;
            const yLo = bytes[pos], yHi = bytes[pos + 1]; pos += 2;
            const xSign = (xHi & 0x80) ? -1 : 1;
            const ySign = (yHi & 0x80) ? -1 : 1;
            const cx = ((xHi & 0x7F) << 8 | xLo) * xSign;
            const cy = ((yHi & 0x7F) << 8 | yLo) * ySign;
            if (pos >= bytes.length) break;
            const typesCount = bytes[pos] + 1; pos += 1;
            for (let tt = 0; tt < typesCount; tt++) {
                if (pos + 1 > bytes.length) break;
                const type = bytes[pos]; pos += 1;
                const count = bytes[pos] + 1; pos += 1;
                for (let i = 0; i < count; i++) {
                    if (pos + 2 > bytes.length) break;
                    const position = bytes[pos]; pos += 1;
                    const state = bytes[pos]; pos += 1;
                    const localX = position & 0x0F;
                    const localY = (position >> 4) & 0x0F;
                    const rotation = state & 0x03;
                    const flipped = !!(state & 0x04);
                    const gx = cx * 16 + localX;
                    const gy = cy * 16 + localY;
                    cells.set(`${gx},${gy}`, { type, rotation, flipped });
                }
            }
        }
        return cells;
    }

    function computeDiff(before, after) {
        const added = [];
        const removed = [];
        const changedType = [];
        const changedRotation = [];
        const allKeys = new Set();
        before.forEach((_, k) => allKeys.add(k));
        after.forEach((_, k) => allKeys.add(k));
        for (const key of allKeys) {
            const a = before.get(key);
            const b = after.get(key);
            if (!a && b) added.push(key);
            else if (a && !b) removed.push(key);
            else if (a && b) {
                if (a.type !== b.type) changedType.push(key);
                else if (a.rotation !== b.rotation || a.flipped !== b.flipped) changedRotation.push(key);
            }
        }
        return { added, removed, changedType, changedRotation };
    }

    // ============================================================
    // Styles
    // ============================================================
    function ensureStyles() {
        if (document.querySelector('#file-buttons-style')) return;
        const style = document.createElement('style');
        style.id = 'file-buttons-style';
        style.textContent = `
            .ui-history-button-container {
                position: fixed; top: 1vmin; right: 1vmin; z-index: 101;
                display: flex; gap: 0.6vmin; align-items: center;
            }
            .ui-history-button,
            .ui-snapshot-quick-button {
                width: 6vmin; height: 6vmin;
                min-width: 44px; min-height: 44px;
                background: #ddd; border: none; border-radius: 1vmin;
                cursor: pointer; font-size: 3vmin;
                display: flex; align-items: center; justify-content: center;
                transition: background 0.15s;
                touch-action: manipulation;
                -webkit-tap-highlight-color: transparent;
                -webkit-user-select: none;
                user-select: none;
                font-family: 'Nunito', 'Segoe UI Emoji', 'Apple Color Emoji', 'Noto Color Emoji', sans-serif;
            }
            .ui-history-button:hover,
            .ui-snapshot-quick-button:hover { background: #3556a3; }

            .ui-history-panel,
            .ui-files-panel {
                position: fixed; top: 0; right: 0;
                width: 320px; max-width: 85vw;
                height: 100vh;
                height: 100dvh;
                box-sizing: border-box;
                background: #fff;
                box-shadow: -4px 0 16px rgba(0,0,0,0.15);
                transform: translateX(100%);
                transition: transform 0.25s ease-out;
                z-index: 250;
                display: flex; flex-direction: column;
                font-family: 'Nunito', 'Segoe UI Emoji', 'Apple Color Emoji', 'Noto Color Emoji', sans-serif;
            }
            .ui-history-panel.open,
            .ui-files-panel.open { transform: translateX(0); }

            .ui-history-header,
            .ui-files-header {
                display: flex; align-items: center; justify-content: space-between;
                padding: 12px 16px; background: #3556a3; color: #fff;
                flex-shrink: 0;
            }
            .ui-history-title,
            .ui-files-title { font-size: 18px; font-weight: bold; }
            
            .ui-history-close,
            .ui-files-close {
                background: transparent; border: none; color: #fff;
                font-size: 26px; line-height: 1; cursor: pointer; padding: 0 6px;
                font-family: Arial, sans-serif;
            }

            .ui-history-top-actions {
                padding: 12px;
                border-bottom: 1px solid #eee;
                flex-shrink: 0;
            }
            .ui-history-action[data-action="snapshot"] {
                width: 100%;
                padding: 10px;
                background: #4CAF50; color: #fff;
                border: none; border-radius: 6px; cursor: pointer;
                font-size: 14px; font-family: inherit; font-weight: bold;
            }
            .ui-history-action[data-action="snapshot"]:hover { background: #388E3C; }

            .ui-history-list { flex: 1; overflow-y: auto; padding: 8px; }
            .ui-history-empty {
                color: #999; text-align: center; padding: 40px 20px; font-size: 14px;
            }
            .ui-history-item {
                padding: 10px 12px; border-radius: 8px;
                border: 1px solid #e0e0e0; margin-bottom: 6px;
                background: #fafafa; display: flex; flex-direction: column; gap: 8px;
            }
            .ui-history-item-time { font-size: 12px; color: #777; }
            .ui-history-item-note { font-size: 14px; color: #333; word-wrap: break-word; }
            
            .ui-history-item-actions {
                display: flex; gap: 6px; margin-top: 4px;
            }
            .ui-history-btn {
                flex: 1; padding: 6px 8px;
                border: none; border-radius: 5px;
                cursor: pointer; font-family: inherit; font-size: 12px;
                font-weight: bold; color: #fff;
            }
            .ui-history-btn.restore { background: #3556a3; }
            .ui-history-btn.restore:hover { background: #213f85; }
            .ui-history-btn.compare { background: #f2c200; color: #333; }
            .ui-history-btn.compare:hover { background: #d8ad00; }
            .ui-history-btn.delete { background: #c62828; }
            .ui-history-btn.delete:hover { background: #a01717; }

            .ui-history-counter {
                padding: 12px 16px; font-size: 12px; color: #777;
                border-top: 1px solid #eee; text-align: center;
                flex-shrink: 0;
            }

            /* Files panel */
            .ui-files-body {
                flex: 1; overflow-y: auto; padding: 16px;
                display: flex; flex-direction: column; gap: 10px;
            }
            .ui-files-group-title {
                font-size: 12px; font-weight: bold; color: #777;
                text-transform: uppercase; letter-spacing: 0.05em;
                margin-top: 4px; margin-bottom: 2px;
            }
            .ui-files-btn {
                display: flex; align-items: center; gap: 10px;
                padding: 12px 14px;
                background: #3556a3; color: #fff;
                border: none; border-radius: 8px; cursor: pointer;
                font-family: inherit; font-size: 14px; font-weight: bold;
                text-align: left;
                transition: background 0.15s;
            }
            .ui-files-btn:hover { background: #213f85; }
            .ui-files-btn .ui-files-btn-icon {
                font-size: 18px; flex-shrink: 0; width: 24px; text-align: center;
            }
            .ui-files-btn .ui-files-btn-label { flex: 1; min-width: 0; }
            .ui-files-hint {
                font-size: 12px; color: #999;
                padding: 4px 4px 0; line-height: 1.4;
            }

            .ui-diff-overlay-canvas {
                position: fixed;
                pointer-events: none;
                z-index: 5;
            }
            .ui-diff-legend {
                position: fixed;
                left: 1vmin;
                bottom: 1vmin;
                background: rgba(0, 0, 0, 0.85);
                color: #fff;
                padding: 12px 16px;
                border-radius: 10px;
                font-family: 'Nunito', 'Segoe UI Emoji', 'Apple Color Emoji', 'Noto Color Emoji', sans-serif;
                font-size: 14px;
                z-index: 300;
                display: flex;
                flex-direction: column;
                gap: 6px;
                pointer-events: auto;
                min-width: 220px;
            }
            .ui-diff-legend-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin-bottom: 4px;
            }
            .ui-diff-legend-title {
                font-weight: bold;
                font-size: 15px;
            }
            .ui-diff-legend-close {
                background: transparent;
                border: none;
                color: #fff;
                font-size: 22px;
                line-height: 1;
                cursor: pointer;
                padding: 0;
                font-family: Arial, sans-serif;
            }
            .ui-diff-legend-item {
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .ui-diff-color {
                display: inline-block;
                width: 14px;
                height: 14px;
                border-radius: 3px;
                flex-shrink: 0;
            }

            @media (orientation: portrait) {
                .ui-history-panel,
                .ui-files-panel { width: 85vw; }
                .ui-history-button-container { top: 14vmin; }
                .ui-history-button,
                .ui-snapshot-quick-button {
                    width: 10vw; height: 10vw;
                    min-width: 0; min-height: 0; font-size: 5vw;
                }
            }
        `;
        document.head.appendChild(style);
    }

    // ============================================================
    // File operations
    // ============================================================
    function getMapName() {
        const nameInput = document.querySelector('.ui-menu-map-name-input');
        if (nameInput && nameInput.value.trim() !== '') return nameInput.value.trim();
        const page = window.game?.navigation?.gamePage;
        if (page?.mapInfo?.name) return page.mapInfo.name;
        return 'map';
    }
    function getTimestamp() {
        const now = new Date();
        return now.getFullYear() + '-' +
            String(now.getMonth() + 1).padStart(2, '0') + '-' +
            String(now.getDate()).padStart(2, '0') + '_' +
            String(now.getHours()).padStart(2, '0') + '-' +
            String(now.getMinutes()).padStart(2, '0') + '-' +
            String(now.getSeconds()).padStart(2, '0');
    }

    // После загрузки файла приводим состояние игры в соответствие с картой:
    // иначе mapInfo.data остаётся от старой карты, и автосохранение каждые
    // 30 секунд пытается заново сохранить большую карту.
    function afterFileLoad(game) {
        try {
            const gp = window.game?.navigation?.gamePage;
            if (gp && gp.mapInfo) {
                gp.mapInfo.data = window.game.Utils.arrayBufferToBase64(
                    window.game.save(game.gameMap)
                );
            }

            const sm = game.selectedMap;
            if (sm) {
                if (typeof sm.clear === 'function') sm.clear();
                if (typeof sm.clearCurrentSelection === 'function') sm.clearCurrentSelection();
                if (sm.arrowsToPut && typeof sm.arrowsToPut.clear === 'function') sm.arrowsToPut.clear();
                if (sm.arrowsToPutOriginal && typeof sm.arrowsToPutOriginal.clear === 'function') sm.arrowsToPutOriginal.clear();
                if (sm.tempMap && typeof sm.tempMap.clear === 'function') sm.tempMap.clear();
                sm.currentSelectionFirstPoint = undefined;
                sm.currentSelectionSecondPoint = undefined;
                sm.rotationState = 0;
                sm.flipState = false;
            }
            game.isInPasteMode = false;
            game.drawPastedArrows = false;

            const history = gp && gp.history;
            if (history && Array.isArray(history.states)) {
                const Ctor = history.states[0] && history.states[0].constructor;
                if (typeof Ctor === 'function') {
                    history.states = [new Ctor()];
                    history.current = 0;
                } else {
                    history.states = [];
                    history.current = -1;
                }
                history.lastChangeTime = 0;
            }
            game.screenUpdated = true;
        } catch (e) {
            console.warn('[inject.js] afterFileLoad error:', e);
        }
    }

    // Загружаем файл не в текущую GameMap (это ломает GraphDLC: его GameMap.clear()
    // снимает подписки графа на циклы), а переоткрываем карту новым GamePage,
    // как это делает сама игра при обычном открытии карты.
    function reopenMapWithData(dataBase64, name) {
        const nav = window.game?.navigation;
        const gp = nav?.gamePage;
        if (!nav || !gp || !gp.mapInfo || typeof dataBase64 !== 'string' || !dataBase64) {
            return false;
        }
        const mapInfo = gp.mapInfo;
        if (typeof name === 'string' && name) mapInfo.name = name;

        // Текущую карту не сохраняем: файл заменяет её, как и раньше.
        try {
            gp.saveMap = async function() { return 200; };
        } catch (e) {}

        const finish = () => {
            if (nav.gamePage === gp) nav.gamePage = null;
            mapInfo.data = dataBase64;
            try {
                nav.goToGame('return', mapInfo);
            } catch (e) {
                console.warn('[inject.js] reopen map failed:', e);
            }
            closeFilesPanel();
            closeMenu();
        };

        Promise.resolve().then(() => gp.dispose()).then(finish).catch(err => {
            console.warn('[inject.js] dispose before reopen failed:', err);
            finish();
        });
        return true;
    }

    // Совместимость с GraphDLC и другими модами, которые расширяют GameMap.
    (function installGameCompat() {
        window.__laGameCompat = {
            // Пересоздаёт GraphDLC-граф после GameMap.clear(). Иначе clear()
            // снимает подписки CycleManager и движок работает без оптимизации.
            clearMapForRebuild(gameMap) {
                if (!gameMap) return;
                gameMap.clear();
                const graph = gameMap.graph;
                if (!graph) return;

                // GraphDLC оставляет пустые чанки в Map; их astIndex после
                // пересоздания графа должен снова стать пустым.
                try {
                    gameMap.chunks.forEach(chunk => {
                        if (chunk && 'astIndex' in chunk) chunk.astIndex = null;
                    });
                } catch (e) {}

                const GraphCtor = graph.constructor;
                if (typeof GraphCtor === 'function') {
                    try {
                        gameMap.graph = new GraphCtor(gameMap);
                    } catch (e) {
                        console.warn('[inject.js] GraphDLC graph reinit failed:', e);
                    }
                }
            },
            beginGraphLoading(gameMap) {
                const updater = gameMap?.graph?.updater;
                if (updater && typeof updater.beginLoading === 'function') {
                    try { updater.beginLoading(); } catch (e) {}
                }
            },
            endGraphLoading(gameMap) {
                const updater = gameMap?.graph?.updater;
                if (updater && typeof updater.endLoading === 'function') {
                    try { updater.endLoading(); } catch (e) {}
                }
            },
            notifyArrowState(gameMap, arrow, chunk, x, y) {
                if (gameMap && typeof gameMap.updateArrowState === 'function') {
                    try { gameMap.updateArrowState(arrow, chunk, x, y); } catch (e) {}
                }
            },
        };
    })();

    function saveMapToArrows() {
        const game = window.game?.navigation?.gamePage?.game;
        if (!game) { alert(t('Игра не загружена.', 'Game not loaded.')); return; }
        try {
            const filename = `${getMapName()}_${getTimestamp()}.arrows`;
            const data = window.game.save(game.gameMap);
            const base64 = window.game.Utils.arrayBufferToBase64(data);
            const blob = new Blob([base64], { type: 'application/octet-stream' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = filename;
            document.body.appendChild(a); a.click();
            document.body.removeChild(a); URL.revokeObjectURL(url);
        } catch (err) {
            alert(t('Не удалось: ', 'Failed: ') + err.message);
        }
    }

    function loadMapFromArrows() {
        const game = window.game?.navigation?.gamePage?.game;
        if (!game) { alert(t('Игра не загружена.', 'Game not loaded.')); return; }
        if (!confirm(t('Загрузка очистит текущую карту. Продолжить?',
                       'Load new map? Current will be cleared.'))) return;
        const input = document.createElement('input');
        input.type = 'file'; input.accept = '.arrows';
        input.onchange = e => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = ev => {
                try {
                    const bytes = base64ToU8(ev.target.result);
                    const dataB64 = window.game.Utils.arrayBufferToBase64(bytes);
                    if (reopenMapWithData(dataB64, null)) return;

                    if (window.__laGameCompat?.clearMapForRebuild) {
                        window.__laGameCompat.clearMapForRebuild(game.gameMap);
                    } else {
                        game.gameMap.clear();
                    }
                    game.selectedMap.clear();
                    window.game.load(game.gameMap, bytes);
                    afterFileLoad(game);
                    closeFilesPanel();
                    closeMenu();
                } catch (err) {
                    alert(t('Ошибка: ', 'Error: ') + err.message);
                }
            };
            reader.readAsText(file);
        };
        input.click();
    }

    async function saveMapToJson() {
        const game = window.game?.navigation?.gamePage?.game;
        if (!game) { alert(t('Игра не загружена.', 'Game not loaded.')); return; }
        if (typeof CompressionStream === 'undefined') { alert('No CompressionStream'); return; }
        try {
            const filename = `${getMapName()}_${getTimestamp()}.json`;
            const v0 = new Uint8Array(window.game.save(game.gameMap));
            const v2 = convertV0ToV2(v0);
            const compressed = await zlibCompress(v2);

            const withPrefix = new Uint8Array(3 + compressed.length);
            withPrefix[0] = 0x04; withPrefix[1] = 0x00; withPrefix[2] = 0x01;
            withPrefix.set(compressed, 3);
            const b64 = u8ToBase64(withPrefix);

            const json = { name: getMapName(), version: 6, data: b64, arrows: { "30": false } };
            const blob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = filename;
            document.body.appendChild(a); a.click();
            document.body.removeChild(a); URL.revokeObjectURL(url);
        } catch (err) {
            alert(t('Не удалось: ', 'Failed: ') + err.message);
        }
    }

    function loadMapFromJson() {
        const game = window.game?.navigation?.gamePage?.game;
        if (!game) { alert(t('Игра не загружена.', 'Game not loaded.')); return; }
        if (typeof DecompressionStream === 'undefined') { alert('No DecompressionStream'); return; }
        if (!confirm(t('Загрузка очистит текущую карту. Продолжить?',
                       'Load new map? Current will be cleared.'))) return;

        const input = document.createElement('input');
        input.type = 'file'; input.accept = '.json';
        input.onchange = e => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async ev => {
                try {
                    const json = JSON.parse(ev.target.result);
                    if (!json.data || typeof json.data !== 'string') throw new Error('Missing "data"');

                    const allBytes = base64ToU8(json.data);
                    const version = allBytes.length >= 2 ? (allBytes[0] | (allBytes[1] << 8)) : 0;
                    console.log('[inject.js] load .json: version =', version, '| total =', allBytes.length);

                    const zStart = findZlibStart(allBytes);
                    if (zStart < 0) throw new Error('Zlib header not found');
                    const compressed = allBytes.subarray(zStart);
                    const body = await zlibDecompress(compressed);
                    const v0 = convertSteamToV0(body, version);

                    const dataB64 = window.game.Utils.arrayBufferToBase64(v0);
                    if (reopenMapWithData(dataB64, json.name || null)) return;

                    if (window.__laGameCompat?.clearMapForRebuild) {
                        window.__laGameCompat.clearMapForRebuild(game.gameMap);
                    } else {
                        game.gameMap.clear();
                    }
                    game.selectedMap.clear();
                    window.game.load(game.gameMap, v0);
                    afterFileLoad(game);

                    const nameInput = document.querySelector('.ui-menu-map-name-input');
                    if (nameInput && json.name) nameInput.value = json.name;
                    closeFilesPanel();
                    closeMenu();
                } catch (err) {
                    alert(t('Не удалось: ', 'Failed: ') + err.message);
                }
            };
            reader.readAsText(file);
        };
        input.click();
    }

    function closeMenu() {
        const menuPanel = document.querySelector('.ui-menu-panel');
        if (menuPanel) {
            const b = menuPanel.querySelector('.ui-menu-back-button');
            if (b) b.click();
        }
    }

    // ============================================================
    // Files panel
    // ============================================================
    let filesPanel = null;

    function buildFilesPanel() {
        if (filesPanel) return filesPanel;
        ensureStyles();
        const panel = document.createElement('div');
        panel.className = 'ui-files-panel';
        panel.onpointerdown = e => e.stopPropagation();

        const header = document.createElement('div');
        header.className = 'ui-files-header';
        const titleEl = document.createElement('span');
        titleEl.className = 'ui-files-title';
        titleEl.textContent = t('💾 Файлы карты', '💾 Map files');
        const closeBtn = document.createElement('button');
        closeBtn.className = 'ui-files-close';
        closeBtn.textContent = '×';
        closeBtn.onclick = closeFilesPanel;
        header.appendChild(titleEl);
        header.appendChild(closeBtn);
        panel.appendChild(header);

        const body = document.createElement('div');
        body.className = 'ui-files-body';

        const arrowsTitle = document.createElement('div');
        arrowsTitle.className = 'ui-files-group-title';
        arrowsTitle.textContent = t('.arrows (родной формат)', '.arrows (native format)');
        body.appendChild(arrowsTitle);

        const saveArrowsBtn = document.createElement('button');
        saveArrowsBtn.className = 'ui-files-btn';
        saveArrowsBtn.innerHTML =
            '<span class="ui-files-btn-icon">💾</span>' +
            '<span class="ui-files-btn-label">' +
            t('Сохранить .arrows', 'Save .arrows') + '</span>';
        saveArrowsBtn.onclick = e => { e.stopPropagation(); saveMapToArrows(); };
        body.appendChild(saveArrowsBtn);

        const loadArrowsBtn = document.createElement('button');
        loadArrowsBtn.className = 'ui-files-btn';
        loadArrowsBtn.innerHTML =
            '<span class="ui-files-btn-icon">📂</span>' +
            '<span class="ui-files-btn-label">' +
            t('Загрузить .arrows', 'Load .arrows') + '</span>';
        loadArrowsBtn.onclick = e => { e.stopPropagation(); loadMapFromArrows(); };
        body.appendChild(loadArrowsBtn);

        const jsonTitle = document.createElement('div');
        jsonTitle.className = 'ui-files-group-title';
        jsonTitle.style.marginTop = '14px';
        jsonTitle.textContent = t('.json (формат Steam)', '.json (Steam format)');
        body.appendChild(jsonTitle);

        const saveJsonBtn = document.createElement('button');
        saveJsonBtn.className = 'ui-files-btn';
        saveJsonBtn.innerHTML =
            '<span class="ui-files-btn-icon">💾</span>' +
            '<span class="ui-files-btn-label">' +
            t('Сохранить .json', 'Save .json') + '</span>';
        saveJsonBtn.onclick = e => { e.stopPropagation(); saveMapToJson(); };
        body.appendChild(saveJsonBtn);

        const loadJsonBtn = document.createElement('button');
        loadJsonBtn.className = 'ui-files-btn';
        loadJsonBtn.innerHTML =
            '<span class="ui-files-btn-icon">📂</span>' +
            '<span class="ui-files-btn-label">' +
            t('Загрузить .json', 'Load .json') + '</span>';
        loadJsonBtn.onclick = e => { e.stopPropagation(); loadMapFromJson(); };
        body.appendChild(loadJsonBtn);

        const quadTitle = document.createElement('div');
        quadTitle.className = 'ui-files-group-title';
        quadTitle.style.marginTop = '14px';
        quadTitle.textContent = t('Квадранты больших карт', 'Large map quadrants');
        body.appendChild(quadTitle);

        const splitBtn = document.createElement('button');
        splitBtn.className = 'ui-files-btn';
        splitBtn.innerHTML =
            '<span class="ui-files-btn-icon">✂</span>' +
            '<span class="ui-files-btn-label">' +
            t('Разбить на 4 квадранта', 'Split into 4 quadrants') + '</span>';
        splitBtn.onclick = e => {
            e.stopPropagation();
            const api = window.__laQuadrants;
            if (api && typeof api.splitCurrentMap === 'function') api.splitCurrentMap();
            else alert(t('Модуль квадрантов не загружен.', 'Quadrants module is not loaded.'));
        };
        body.appendChild(splitBtn);

        const autoPlaceBtn = document.createElement('button');
        autoPlaceBtn.className = 'ui-files-btn';
        autoPlaceBtn.innerHTML =
            '<span class="ui-files-btn-icon">🎯</span>' +
            '<span class="ui-files-btn-label">' +
            t('Авторазмещение по квадрантам', 'Auto-place across quadrants') + '</span>';
        autoPlaceBtn.onclick = e => {
            e.stopPropagation();
            const api = window.__laQuadrants;
            if (api && typeof api.autoPlaceCurrentMap === 'function') api.autoPlaceCurrentMap();
            else alert(t('Модуль квадрантов не загружен.', 'Quadrants module is not loaded.'));
        };
        body.appendChild(autoPlaceBtn);

        const axesBtn = document.createElement('button');
        axesBtn.className = 'ui-files-btn';
        axesBtn.innerHTML =
            '<span class="ui-files-btn-icon">📐</span>' +
            '<span class="ui-files-btn-label">' +
            t('Показать/скрыть оси квадрантов', 'Show/hide quadrant axes') + '</span>';
        axesBtn.onclick = e => {
            e.stopPropagation();
            const api = window.__laQuadrants;
            if (api && typeof api.toggleAxes === 'function') api.toggleAxes();
        };
        body.appendChild(axesBtn);

        const quadHint = document.createElement('div');
        quadHint.className = 'ui-files-hint';
        quadHint.textContent = t(
            'Большие карты хранятся четырьмя картами с именами _Q1_… _Q4_. ' +
            'Набор квадрантов всегда приватный. В онлайн-режиме проверяется лимит количества карт.',
            'Large maps are stored as four maps named _Q1_… _Q4_. ' +
            'A quadrant set is always private. In online mode the map-count limit is checked.'
        );
        body.appendChild(quadHint);

        const hint = document.createElement('div');
        hint.className = 'ui-files-hint';
        hint.textContent = t(
            'Загрузка файла очистит текущую карту. Перед загрузкой сохраните текущую, если она нужна.',
            'Loading a file will clear the current map. Save the current map first if needed.'
        );
        body.appendChild(hint);

        panel.appendChild(body);
        document.body.appendChild(panel);
        filesPanel = panel;
        return panel;
    }

    function toggleFilesPanel() {
        const panel = buildFilesPanel();
        if (panel.classList.contains('open')) { closeFilesPanel(); return; }

        document.querySelectorAll('.ui-history-panel.open, .ui-nav-panel.open')
            .forEach(p => p.classList.remove('open'));

        if (typeof window.__laExitDiffMode === 'function') window.__laExitDiffMode();
        panel.classList.add('open');
    }

    function closeFilesPanel() {
        if (filesPanel) filesPanel.classList.remove('open');
    }

    // ============================================================
    // Snapshots — IndexedDB
    // ============================================================
    const HISTORY_DB_NAME = 'arrowsHistory';
    const HISTORY_DB_VERSION = 1;
    const HISTORY_STORE = 'snapshots';
    const HISTORY_LIMIT = 100;

    function openHistoryDB() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(HISTORY_DB_NAME, HISTORY_DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(HISTORY_STORE)) {
                    const store = db.createObjectStore(HISTORY_STORE, { keyPath: 'id', autoIncrement: true });
                    store.createIndex('byMap', 'mapId', { unique: false });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function historyAdd(entry) {
        const db = await openHistoryDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(HISTORY_STORE, 'readwrite');
            const req = tx.objectStore(HISTORY_STORE).add(entry);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function historyGetByMap(mapId) {
        const db = await openHistoryDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(HISTORY_STORE, 'readonly');
            const idx = tx.objectStore(HISTORY_STORE).index('byMap');
            const req = idx.getAll(IDBKeyRange.only(mapId));
            req.onsuccess = () => {
                const list = req.result || [];
                list.sort((a, b) => b.timestamp - a.timestamp);
                resolve(list);
            };
            req.onerror = () => reject(req.error);
        });
    }

    async function historyGetById(id) {
        const db = await openHistoryDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(HISTORY_STORE, 'readonly');
            const req = tx.objectStore(HISTORY_STORE).get(id);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function historyDelete(id) {
        const db = await openHistoryDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(HISTORY_STORE, 'readwrite');
            const req = tx.objectStore(HISTORY_STORE).delete(id);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    function formatTimestamp(ts) {
        const d = new Date(ts);
        const pad = n => String(n).padStart(2, '0');
        return `${pad(d.getDate())}.${pad(d.getMonth()+1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function getCurrentMapId() {
        return window.game?.navigation?.gamePage?.mapInfo?.id;
    }

    function createHistoryButton() {
        if (document.querySelector('.ui-history-button-container')) return;
        ensureStyles();
        const container = document.createElement('div');
        container.className = 'ui-history-button-container';

        const filesBtn = document.createElement('button');
        filesBtn.className = 'ui-snapshot-quick-button';
        filesBtn.innerText = '💾';
        filesBtn.title = t('Файлы карты (.arrows / .json)', 'Map files (.arrows / .json)');
        filesBtn.onclick = e => { e.stopPropagation(); toggleFilesPanel(); };
        container.appendChild(filesBtn);

        const navBtn = document.createElement('button');
        navBtn.className = 'ui-snapshot-quick-button';
        navBtn.innerText = '🧭';
        navBtn.title = t('Быстрый переход', 'Quick navigation');
        navBtn.onclick = e => {
            e.stopPropagation();
            if (typeof window.__laToggleNavigation === 'function') {
                window.__laToggleNavigation();
            }
        };
        container.appendChild(navBtn);

        const histBtn = document.createElement('button');
        histBtn.className = 'ui-history-button';
        histBtn.innerText = '🕓';
        histBtn.title = t('Снимки', 'Snapshots');
        histBtn.onclick = e => { e.stopPropagation(); toggleHistoryPanel(); };
        container.appendChild(histBtn);

        document.body.appendChild(container);
    }

    function updateHistoryButtonVisibility() {
        const inGame = !!document.querySelector('.ui-menu-button-container');
        const existing = document.querySelector('.ui-history-button-container');
        if (inGame && !existing) createHistoryButton();
        else if (!inGame && existing) {
            existing.remove();
            closeHistoryPanel();
            closeFilesPanel();
            if (typeof window.__laCloseNavigation === 'function') {
                window.__laCloseNavigation();
            }
            exitDiffMode();
        }
    }

    // ============================================================
    // Snapshots panel
    // ============================================================
    let historyPanel = null;

    function buildHistoryPanel() {
        if (historyPanel) return historyPanel;
        ensureStyles();
        const panel = document.createElement('div');
        panel.className = 'ui-history-panel';
        panel.onpointerdown = e => e.stopPropagation();

        const header = document.createElement('div');
        header.className = 'ui-history-header';
        const titleEl = document.createElement('span');
        titleEl.className = 'ui-history-title';
        titleEl.textContent = t('Снимки', 'Snapshots');
        const closeBtn = document.createElement('button');
        closeBtn.className = 'ui-history-close';
        closeBtn.textContent = '×';
        closeBtn.onclick = closeHistoryPanel;
        header.appendChild(titleEl);
        header.appendChild(closeBtn);
        panel.appendChild(header);

        const topActions = document.createElement('div');
        topActions.className = 'ui-history-top-actions';
        const btnSnapshot = document.createElement('button');
        btnSnapshot.className = 'ui-history-action';
        btnSnapshot.dataset.action = 'snapshot';
        btnSnapshot.textContent = t('📌 Сделать снимок', '📌 Snapshot');
        btnSnapshot.onclick = () => createSnapshot();
        topActions.appendChild(btnSnapshot);
        panel.appendChild(topActions);

        const listEl = document.createElement('div');
        listEl.className = 'ui-history-list';
        panel.appendChild(listEl);

        const counterEl = document.createElement('div');
        counterEl.className = 'ui-history-counter';
        counterEl.textContent = `0 / ${HISTORY_LIMIT}`;
        panel.appendChild(counterEl);

        document.body.appendChild(panel);
        historyPanel = panel;
        return panel;
    }

    function toggleHistoryPanel() {
        const panel = buildHistoryPanel();
        if (panel.classList.contains('open')) {
            closeHistoryPanel();
        } else {
            exitDiffMode();
            document.querySelectorAll('.ui-nav-panel.open, .ui-files-panel.open')
                .forEach(p => p.classList.remove('open'));
            panel.classList.add('open');
            refreshHistoryList();
        }
    }

    function closeHistoryPanel() {
        if (historyPanel) historyPanel.classList.remove('open');
        exitDiffMode();
    }

    async function refreshHistoryList() {
        if (!historyPanel) return;
        const mapId = getCurrentMapId();
        const listEl = historyPanel.querySelector('.ui-history-list');
        const counterEl = historyPanel.querySelector('.ui-history-counter');

        listEl.innerHTML = '';

        if (!mapId) {
            const empty = document.createElement('div');
            empty.className = 'ui-history-empty';
            empty.textContent = t('Откройте карту', 'Open a map');
            listEl.appendChild(empty);
            counterEl.textContent = `0 / ${HISTORY_LIMIT}`;
            return;
        }

        const list = await historyGetByMap(mapId);
        counterEl.textContent = `${list.length} / ${HISTORY_LIMIT}`;

        if (list.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'ui-history-empty';
            empty.textContent = t('Пока нет снимков', 'No snapshots yet');
            listEl.appendChild(empty);
        } else {
            for (const s of list) {
                const item = document.createElement('div');
                item.className = 'ui-history-item';

                const timeEl = document.createElement('div');
                timeEl.className = 'ui-history-item-time';
                timeEl.textContent = formatTimestamp(s.timestamp);

                const noteEl = document.createElement('div');
                noteEl.className = 'ui-history-item-note';
                noteEl.textContent = s.note || '';

                const actionsEl = document.createElement('div');
                actionsEl.className = 'ui-history-item-actions';

                const btnRestore = document.createElement('button');
                btnRestore.className = 'ui-history-btn restore';
                btnRestore.textContent = t('↺ Восстановить', '↺ Restore');
                btnRestore.onclick = (e) => {
                    e.stopPropagation();
                    restoreSnapshot(s.id);
                };
                actionsEl.appendChild(btnRestore);

                const btnCompare = document.createElement('button');
                btnCompare.className = 'ui-history-btn compare';
                btnCompare.textContent = t('⚖ Сравнить', '⚖ Compare');
                btnCompare.onclick = (e) => {
                    e.stopPropagation();
                    compareSelectedSnapshot(s.id);
                };
                actionsEl.appendChild(btnCompare);

                const btnDelete = document.createElement('button');
                btnDelete.className = 'ui-history-btn delete';
                btnDelete.textContent = t('🗑 Удалить', '🗑 Delete');
                btnDelete.onclick = (e) => {
                    e.stopPropagation();
                    deleteSelectedSnapshot(s.id);
                };
                actionsEl.appendChild(btnDelete);

                item.appendChild(timeEl);
                item.appendChild(noteEl);
                item.appendChild(actionsEl);
                listEl.appendChild(item);
            }
        }
    }

    async function createSnapshot() {
        const game = window.game?.navigation?.gamePage?.game;
        const mapId = getCurrentMapId();
        if (!game || !mapId) {
            alert(t('Откройте карту и попробуйте снова.', 'Open a map and try again.'));
            return;
        }

        const existing = await historyGetByMap(mapId);
        if (existing.length >= HISTORY_LIMIT) {
            if (!confirm(t(
                `Лимит ${HISTORY_LIMIT} снимков достигнут. Удалить самый старый?`,
                `Snapshot limit of ${HISTORY_LIMIT} reached. Delete oldest?`
            ))) return;
            await historyDelete(existing[existing.length - 1].id);
        }

        const raw = prompt(t('Заметка к снимку:', 'Snapshot note:'), '');
        if (raw === null) return;
        const note = raw.trim() || t('Снимок', 'Snapshot');

        const data = window.game.save(game.gameMap);
        const base64 = window.game.Utils.arrayBufferToBase64(data);

        await historyAdd({
            mapId,
            name: getMapName(),
            timestamp: Date.now(),
            note,
            data: base64
        });

        if (historyPanel && historyPanel.classList.contains('open')) {
            await refreshHistoryList();
        }
    }

    async function restoreSnapshot(id) {
        const gamePage = window.game?.navigation?.gamePage;
        const mapInfo = gamePage?.mapInfo;
        if (!gamePage || !mapInfo) {
            alert(t('Откройте карту и попробуйте снова.', 'Open a map and try again.'));
            return;
        }
        if (id === null || id === undefined) return;

        const snapshot = await historyGetById(id);
        if (!snapshot) {
            alert(t('Снимок не найден.', 'Snapshot not found.'));
            return;
        }

        const noteLine = snapshot.note ? `\n\n${t('Заметка:', 'Note:')} «${snapshot.note}»` : '';
        if (!confirm(t(
            `Восстановить карту из снимка от ${formatTimestamp(snapshot.timestamp)}?${noteLine}`,
            `Restore map from snapshot at ${formatTimestamp(snapshot.timestamp)}?${noteLine}`
        ))) return;

        try {
            exitDiffMode();
            
            const nav = window.game.navigation;
            const newMapInfo = Object.assign({}, mapInfo, { data: snapshot.data });

            if (nav.gamePage) {
                try { await nav.gamePage.dispose(); }
                catch (e) { console.warn('[inject.js] dispose error:', e); }
                nav.gamePage = null;
            }
            nav.goToGame('go', newMapInfo);
            
            closeHistoryPanel();
        } catch (err) {
            alert(t('Не удалось восстановить: ', 'Restore failed: ') + err.message);
        }
    }

    async function deleteSelectedSnapshot(id) {
        if (id === null || id === undefined) return;

        const snapshot = await historyGetById(id);
        if (!snapshot) {
            alert(t('Снимок не найден.', 'Snapshot not found.'));
            return;
        }

        const noteLine = snapshot.note ? `\n\n${t('Заметка:', 'Note:')} «${snapshot.note}»` : '';
        if (!confirm(t(
            `Удалить снимок от ${formatTimestamp(snapshot.timestamp)}?${noteLine}`,
            `Delete snapshot from ${formatTimestamp(snapshot.timestamp)}?${noteLine}`
        ))) return;

        try {
            await historyDelete(id);
            await refreshHistoryList();
        } catch (err) {
            alert(t('Не удалось удалить: ', 'Delete failed: ') + err.message);
        }
    }

    // ============================================================
    // Diff mode
    // ============================================================
    let diffActive = false;
    let diffCells = null;
    let diffCanvas = null;
    let diffRafId = null;
    let diffLegend = null;

    function enterDiffMode(snapshot) {
        const game = window.game?.navigation?.gamePage?.game;
        if (!game) return;

        let snapshotCells, currentCells;
        try {
            const snapshotBytes = base64ToU8(snapshot.data);
            snapshotCells = parseV0ToCells(snapshotBytes);
            const currentRaw = new Uint8Array(window.game.save(game.gameMap));
            currentCells = parseV0ToCells(currentRaw);
        } catch (err) {
            alert(t('Не удалось разобрать карту: ', 'Failed to parse map: ') + err.message);
            return;
        }

        const diff = computeDiff(snapshotCells, currentCells);
        const totalChanged = diff.added.length + diff.removed.length +
                             diff.changedType.length + diff.changedRotation.length;

        if (totalChanged === 0) {
            alert(t('Изменений не найдено — карта совпадает со снимком.',
                    'No changes — the map matches the snapshot.'));
            return;
        }

        diffActive = true;
        diffCells = diff;
        startDiffRender();
        showDiffLegend();
    }

    function startDiffRender() {
        const gameCanvas = document.querySelector('canvas.cnv');
        if (!gameCanvas) return;

        if (!diffCanvas) {
            diffCanvas = document.createElement('canvas');
            diffCanvas.className = 'ui-diff-overlay-canvas';
            document.body.appendChild(diffCanvas);
        }

        resizeDiffCanvas();

        function renderLoop() {
            if (!diffActive) return;
            resizeDiffCanvas();
            drawDiff();
            diffRafId = requestAnimationFrame(renderLoop);
        }
        renderLoop();
    }

    function resizeDiffCanvas() {
        const gameCanvas = document.querySelector('canvas.cnv');
        if (!gameCanvas || !diffCanvas) return;
        const rect = gameCanvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio;
        if (diffCanvas.width !== Math.round(rect.width * dpr) ||
            diffCanvas.height !== Math.round(rect.height * dpr)) {
            diffCanvas.width = Math.round(rect.width * dpr);
            diffCanvas.height = Math.round(rect.height * dpr);
        }
        diffCanvas.style.top = rect.top + 'px';
        diffCanvas.style.left = rect.left + 'px';
        diffCanvas.style.width = rect.width + 'px';
        diffCanvas.style.height = rect.height + 'px';
    }

    function drawDiff() {
        const game = window.game?.navigation?.gamePage?.game;
        if (!game || !diffCanvas || !diffCells) return;
        const ctx = diffCanvas.getContext('2d');
        ctx.clearRect(0, 0, diffCanvas.width, diffCanvas.height);

        const scale = game.scale;
        const offsetX = game.offset[0] / CELL_SIZE * scale;
        const offsetY = game.offset[1] / CELL_SIZE * scale;
        const lineWidth = Math.max(2, scale * 0.08);
        const inset = lineWidth / 2;
        const cellSize = scale - lineWidth;

        function outline(key, color) {
            const [x, y] = key.split(',').map(Number);
            const sx = offsetX + x * scale;
            const sy = offsetY + y * scale;
            if (sx + scale < 0 || sy + scale < 0) return;
            if (sx > diffCanvas.width || sy > diffCanvas.height) return;
            ctx.strokeStyle = color;
            ctx.lineWidth = lineWidth;
            ctx.strokeRect(sx + inset, sy + inset, cellSize, cellSize);
        }

        for (const key of diffCells.added)           outline(key, '#2ecc40');
        for (const key of diffCells.removed)         outline(key, '#ff4136');
        for (const key of diffCells.changedType)     outline(key, '#8B4513');
        for (const key of diffCells.changedRotation) outline(key, '#0074d9');
    }

    function showDiffLegend() {
        if (diffLegend) return;
        diffLegend = document.createElement('div');
        diffLegend.className = 'ui-diff-legend';
        diffLegend.innerHTML = `
            <div class="ui-diff-legend-header">
                <div class="ui-diff-legend-title">${t('Сравнение со снимком','Comparison')}</div>
                <button class="ui-diff-legend-close" title="${t('Закрыть', 'Close')}">×</button>
            </div>
            <div class="ui-diff-legend-item"><span class="ui-diff-color" style="background:#2ecc40"></span>${t('добавлено','added')}</div>
            <div class="ui-diff-legend-item"><span class="ui-diff-color" style="background:#ff4136"></span>${t('удалено','removed')}</div>
            <div class="ui-diff-legend-item"><span class="ui-diff-color" style="background:#8B4513"></span>${t('изменён тип','type changed')}</div>
            <div class="ui-diff-legend-item"><span class="ui-diff-color" style="background:#0074d9"></span>${t('поворот/отражение','rotation/flip')}</div>
        `;
        diffLegend.querySelector('.ui-diff-legend-close').onclick = exitDiffMode;
        document.body.appendChild(diffLegend);
    }

    function exitDiffMode() {
        if (!diffActive && !diffCanvas && !diffLegend) return;
        diffActive = false;
        if (diffRafId) { cancelAnimationFrame(diffRafId); diffRafId = null; }
        if (diffCanvas) { diffCanvas.remove(); diffCanvas = null; }
        if (diffLegend) { diffLegend.remove(); diffLegend = null; }
        diffCells = null;
    }

    async function compareSelectedSnapshot(id) {
        if (id === null || id === undefined) return;
        const snapshot = await historyGetById(id);
        if (!snapshot) {
            alert(t('Снимок не найден.', 'Snapshot not found.'));
            return;
        }
        closeHistoryPanel(); // <-- Скрываем панель снимков перед показом сравнения
        enterDiffMode(snapshot);
    }

    // ============================================================
    // Ctrl+V for maps in new format (Steam v4 / v5)
    // ============================================================
    function looksLikeV0(bytes) {
        return bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0;
    }

    function findZlibStart(bytes) {
        const limit = Math.min(bytes.length - 1, 16);
        for (let i = 0; i < limit; i++) {
            const b0 = bytes[i], b1 = bytes[i + 1];
            if (b0 === 0x78 &&
                (b1 === 0x01 || b1 === 0x9C || b1 === 0xDA || b1 === 0x5E)) {
                return i;
            }
        }
        return -1;
    }

    async function pasteMapFromBase64(text) {
        const allBytes = base64ToU8(text);
        const version = allBytes.length >= 2 ? (allBytes[0] | (allBytes[1] << 8)) : 0;
        console.log('[inject.js] paste: version =', version, '| total =', allBytes.length);

        const zStart = findZlibStart(allBytes);
        if (zStart < 0) throw new Error('Zlib header not found');

        const compressed = allBytes.subarray(zStart);
        console.log('[inject.js] paste: zlib starts at', zStart,
                    '| compressed =', compressed.length, 'bytes');

        const body = await zlibDecompress(compressed);
        console.log('[inject.js] paste: decompressed =', body.length, 'bytes');

        let v0;
        if (version === 4 || version === 5) {
            v0 = convertSteamToV0(body, version);
        } else {
            console.warn('[inject.js] paste: unknown version', version, '→ falling back to v4');
            v0 = convertSteamToV0(body, 4);
        }
        console.log('[inject.js] paste: v0 =', v0.length, 'bytes');

        const v0Base64 = u8ToBase64(v0);

        const gamePage = window.game?.navigation?.gamePage;
        const game = gamePage?.game;
        if (!game) throw new Error(t('Игра не загружена.', 'Game not loaded.'));

        const selectedMap = game.selectedMap;
        if (!selectedMap || typeof selectedMap.pasteFromText !== 'function') {
            throw new Error(t('pasteFromText недоступен.', 'pasteFromText is not available.'));
        }

        const clipCtl = gamePage.playerControls?.clipboard;
        const onPaste = (clipCtl && typeof clipCtl.onPaste === 'function')
            ? clipCtl.onPaste
            : () => { game.drawPastedArrows = true; };
        const onPasteError = (clipCtl && typeof clipCtl.onPasteError === 'function')
            ? clipCtl.onPasteError
            : () => { game.drawPastedArrows = false; game.isInPasteMode = false; };

        selectedMap.pasteFromText(v0Base64, onPaste, onPasteError);
        game.screenUpdated = true;
    }

    document.addEventListener('paste', (e) => {
        const gamePage = window.game?.navigation?.gamePage;
        const game = gamePage?.game;
        if (!game) return;

        const tgt = e.target;
        if (tgt instanceof HTMLElement) {
            const tag = tgt.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tgt.isContentEditable) return;
        }

        const access = gamePage.playerControls?.playerAccess;
        if (access && access.canPaste === false) return;

        const text = e.clipboardData?.getData('text');
        if (!text) return;
        const trimmed = text.trim();
        if (trimmed.length < 20) return;
        if (!/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return;

        let bytes;
        try { bytes = base64ToU8(trimmed); } catch (err) { return; }

        if (looksLikeV0(bytes)) return;
        if (findZlibStart(bytes) < 0) return;

        e.preventDefault();
        e.stopImmediatePropagation();

        pasteMapFromBase64(trimmed).catch(err => {
            console.warn('[inject.js] paste failed:', err);
            alert(t('Не удалось вставить карту: ', 'Failed to paste map: ') + err.message);
        });
    }, true);

    // ============================================================
    // Observers
    // ============================================================
    function observeHistoryButton() {
        const observer = new MutationObserver(() => updateHistoryButtonVisibility());
        observer.observe(document.body, { childList: true, subtree: true });
        setTimeout(updateHistoryButtonVisibility, 1500);
    }

    document.addEventListener('pointerdown', e => {
        if (diffActive && e.target.closest('.ui-menu-button')) {
            exitDiffMode();
        }
    }, true);

    window.__laExitDiffMode = exitDiffMode;

    // ============================================================
    // Stop wheel/touch on our UI panels
    // ============================================================
    function __laIsOurOverlay(el) {
        if (!(el instanceof Element)) return false;
        return !!el.closest(
            '.ui-nav-panel, .ui-history-panel, .ui-files-panel, ' +
            '.ui-diff-legend, .ui-history-button-container'
        );
    }
    ['wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach(ev => {
        document.addEventListener(ev, e => {
            if (__laIsOurOverlay(e.target)) e.stopPropagation();
        }, { capture: true, passive: true });
    });

    observeHistoryButton();

})();