// navigation.js — быстрый переход, слияние и дублирование карт

(function() {
    'use strict';

    const CELL_SIZE = 256;
    const NAV_THUMB = 72;
    const THUMB_SIZE = 128;
    const THUMB_DPR = 2;
    const THUMB_PADDING = 2;
    const THUMB_DB_NAME = 'arrowsThumbnails';
    const THUMB_DB_VERSION = 2;
    const THUMB_STORE = 'thumbs';

    const TYPE_COLORS = {
        1:'#8b0000', 2:'#8b0000', 3:'#8b0000', 4:'#8b0000', 5:'#8b0000',
        6:'#8b0000', 7:'#8b0000', 8:'#8b0000', 9:'#8b0000', 22:'#8b0000', 23:'#8b0000',
        10:'#1e5fbf', 11:'#1e5fbf', 12:'#1e5fbf', 13:'#1e5fbf', 14:'#1e5fbf',
        15:'#f2c200', 16:'#f2c200', 17:'#f2c200', 18:'#f2c200', 19:'#f2c200',
        20:'#7b4b2a', 21:'#7b4b2a', 24:'#7b4b2a',
        25:'#9e9e9e'
    };
    const DEFAULT_COLOR = '#888';

    function getLanguage() {
        const storedLang = localStorage.getItem('lang');
        if (storedLang) return storedLang.startsWith('ru') ? 'ru' : 'en';
        const htmlLang = document.documentElement.lang;
        if (htmlLang && htmlLang.startsWith('ru')) return 'ru';
        const navLang = navigator.language || 'en';
        return navLang.startsWith('ru') ? 'ru' : 'en';
    }
    function t(ru, en) { return getLanguage() === 'ru' ? ru : en; }

    function base64ToU8(b64) {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8;
    }

    function parseV0ToCells(bytes) {
        const cells = new Map();
        if (bytes.length < 4) return cells;
        if ((bytes[0] | (bytes[1] << 8)) !== 0) return cells;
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
                    const gx = cx * 16 + localX;
                    const gy = cy * 16 + localY;
                    cells.set(`${gx},${gy}`, {
                        type,
                        rotation: state & 0x03,
                        flipped: !!(state & 0x04)
                    });
                }
            }
        }
        return cells;
    }

    // ============================================================
    // Режим: online / guest
    // ============================================================
    let navMode = null;
    let navModeTime = 0;
    let navModeDetecting = null;
    const NAV_MODE_TTL = 5000;

    function getStoredAuthMode() {
        return localStorage.getItem('authMode');
    }

    async function detectMode(force) {
        const now = Date.now();
        if (!force && navMode && (now - navModeTime) < NAV_MODE_TTL) return navMode;
        if (navModeDetecting) return navModeDetecting;

        navModeDetecting = (async () => {
            const Routes = window.game?.Routes;
            const stored = getStoredAuthMode();
            let mode = null;

            if (stored === 'guest') {
                mode = 'guest';
            } else if (Routes && typeof Routes.checkConnection === 'function') {
                try {
                    const ok = await Routes.checkConnection();
                    mode = ok ? 'online' : 'guest';
                } catch (e) {
                    mode = null;
                }
            }
            if (mode === null) {
                mode = stored === 'guest' ? 'guest' : 'online';
            }

            console.log('[navigation] mode =', mode, '| authMode =', stored);
            navMode = mode;
            navModeTime = Date.now();
            return mode;
        })();

        try {
            return await navModeDetecting;
        } finally {
            navModeDetecting = null;
        }
    }

    function getCurrentMode() {
        if (navMode) return navMode;
        return getStoredAuthMode() === 'guest' ? 'guest' : 'online';
    }

    // ============================================================
    // IndexedDB: надёжные хелперы (одно соединение, ждём oncomplete)
    // ============================================================
    let arrowsDbPromise = null;

    function idbOpenArrows() {
        if (arrowsDbPromise) return arrowsDbPromise;
        arrowsDbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open('arrows', 2);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('clipboard')) {
                    db.createObjectStore('clipboard', { keyPath: 'id' })
                        .createIndex('id', 'id', { unique: true });
                }
                if (!db.objectStoreNames.contains('mapCache')) {
                    db.createObjectStore('mapCache', { keyPath: 'id' })
                        .createIndex('id', 'id', { unique: true });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return arrowsDbPromise;
    }

    async function idbPutMapCache(record) {
        const db = await idbOpenArrows();
        return new Promise((resolve, reject) => {
            try {
                const tx = db.transaction('mapCache', 'readwrite');
                tx.objectStore('mapCache').put(record);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => reject(tx.error || new Error('tx error'));
                tx.onabort = () => reject(tx.error || new Error('tx abort'));
            } catch (e) { reject(e); }
        });
    }

    async function idbGetMapCache(id) {
        try {
            const db = await idbOpenArrows();
            return await new Promise((resolve) => {
                const tx = db.transaction('mapCache', 'readonly');
                const req = tx.objectStore('mapCache').get(id);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            });
        } catch (e) { return null; }
    }

    async function idbGetAllMapCache() {
        try {
            const db = await idbOpenArrows();
            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction('mapCache', 'readonly');
                    const req = tx.objectStore('mapCache').getAll();
                    req.onsuccess = () => resolve(req.result || []);
                    req.onerror = () => resolve([]);
                } catch (e) { resolve([]); }
            });
        } catch (e) { return []; }
    }

    async function readOneFromMapCache(ArrowsDB, id) {
        // Оставлено для совместимости. Внутри использует общее соединение.
        try {
            const r = await idbGetMapCache(id);
            if (!r || !r.id) return null;
            if (typeof r.name !== 'string') r.name = '';
            if (typeof r.data !== 'string') r.data = '';
            if (typeof r.version !== 'number') r.version = 1;
            if (!Array.isArray(r.tags)) r.tags = [];
            if (typeof r.isPublic !== 'boolean') r.isPublic = false;
            return r;
        } catch (e) {
            console.warn('[navigation] ошибка чтения', id, e);
            return null;
        }
    }

    function idScore(id) {
        if (typeof id !== 'string') return 0;
        if (id.startsWith('local-online-')) return 4;
        if (id.startsWith('local-')) {
            const rest = id.slice(6);
            const n = parseInt(rest, 10);
            if (!isNaN(n) && String(n) === rest) return 3;
            return 1;
        }
        if (id.startsWith('online-')) return 2;
        return 0;
    }

    function idBase(id) {
        if (typeof id !== 'string') return id;
        if (id.startsWith('local-online-')) return id.slice('local-online-'.length);
        if (id.startsWith('online-')) return id.slice('online-'.length);
        return id;
    }

    // ============================================================
    // Загрузка списка карт
    // ============================================================
    async function loadGuestMaps() {
        const ArrowsDB = window.game?.ArrowsDB;
        if (!ArrowsDB) return { maps: [], totalInCache: 0 };

        const all = await idbGetAllMapCache();
        if (!all || all.length === 0) return { maps: [], totalInCache: 0 };

        for (const r of all) {
            if (typeof r.name !== 'string') r.name = '';
            if (typeof r.data !== 'string') r.data = '';
            if (typeof r.version !== 'number') r.version = 1;
            if (!Array.isArray(r.tags)) r.tags = [];
            if (typeof r.isPublic !== 'boolean') r.isPublic = false;
        }

        const named = all.filter(r =>
            r.id && r.name.length > 0 && r.data.length > 0
        );

        const byBase = new Map();
        for (const r of named) {
            const base = idBase(r.id);
            const existing = byBase.get(base);
            if (!existing || idScore(r.id) > idScore(existing.id)) {
                byBase.set(base, r);
            }
        }

        console.log('[navigation] mapCache:', all.length,
                    '| своих карт после дедупа:', byBase.size);
        return { maps: Array.from(byBase.values()), totalInCache: all.length };
    }

    async function loadOnlineMaps() {
        const Routes = window.game?.Routes;
        const ArrowsDB = window.game?.ArrowsDB;
        if (!Routes || !ArrowsDB) return { maps: [], totalInCache: 0 };

        let infos;
        try {
            infos = await Routes.getMapsInfo();
        } catch (e) {
            console.warn('[navigation] getMapsInfo failed:', e);
            return { maps: [], totalInCache: 0 };
        }
        if (!Array.isArray(infos) || infos.length === 0) {
            return { maps: [], totalInCache: 0 };
        }

        const all = await idbGetAllMapCache();
        const cacheById = new Map();
        for (const r of all) {
            if (r && r.id) {
                if (typeof r.name !== 'string') r.name = '';
                if (typeof r.data !== 'string') r.data = '';
                if (typeof r.version !== 'number') r.version = 1;
                cacheById.set(r.id, r);
            }
        }

        const missing = [];
        for (const info of infos) {
            const c = cacheById.get(info.id);
            if (c && typeof c.version === 'number' && c.version >= info.version &&
                typeof c.data === 'string' && c.data.length > 0) {
                info.data = c.data;
                if (typeof c.name === 'string' && c.name) info.name = c.name;
                if (typeof c.isPublic === 'boolean') info.isPublic = c.isPublic;
                if (Array.isArray(c.tags)) info.tags = c.tags;
            } else {
                missing.push(info.id);
            }
        }

        if (missing.length > 0 && typeof Routes.getMaps === 'function') {
            try {
                const loaded = await Routes.getMaps(missing);
                if (Array.isArray(loaded)) {
                    for (const item of loaded) {
                        const info = infos.find(i => i.id === item.id);
                        if (info && typeof item.data === 'string' && item.data.length > 0) {
                            info.data = item.data;
                            if (typeof item.name === 'string') info.name = item.name;
                            if (typeof item.isPublic === 'boolean') info.isPublic = item.isPublic;
                            if (Array.isArray(item.tags)) info.tags = item.tags;
                            idbPutMapCache({
                                id: item.id,
                                name: item.name,
                                data: item.data,
                                version: item.version,
                                isPublic: item.isPublic,
                                tags: item.tags
                            }).catch(() => {});
                        }
                    }
                }
            } catch (e) {}
        }

        return { maps: infos, totalInCache: infos.length };
    }

    function getCurrentMapId() {
        return window.game?.navigation?.gamePage?.mapInfo?.id;
    }

    // ============================================================
    // Миниатюры
    // ============================================================
    let thumbDbPromise = null;
    function getThumbDb() {
        if (thumbDbPromise) return thumbDbPromise;
        thumbDbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(THUMB_DB_NAME, THUMB_DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(THUMB_STORE)) {
                    db.createObjectStore(THUMB_STORE, { keyPath: 'mapId' });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return thumbDbPromise;
    }

    async function thumbGet(db, mapId) {
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(THUMB_STORE, 'readonly');
                const req = tx.objectStore(THUMB_STORE).get(mapId);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            } catch (e) { resolve(null); }
        });
    }

    async function thumbPut(db, mapId, version, dataUrl) {
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(THUMB_STORE, 'readwrite');
                const req = tx.objectStore(THUMB_STORE).put({ mapId, version, dataUrl });
                req.onsuccess = () => resolve();
                req.onerror = () => resolve();
            } catch (e) { resolve(); }
        });
    }

    function generateThumbFromData(map) {
        if (!map || !map.data || map.data.length === 0 || map.data === 'AAAAAA==') return null;
        let bytes;
        try { bytes = base64ToU8(map.data); } catch (e) { return null; }
        const cells = parseV0ToCells(bytes);
        if (cells.size === 0) return null;

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const key of cells.keys()) {
            const [x, y] = key.split(',').map(Number);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
        const width = maxX - minX + 1;
        const height = maxY - minY + 1;

        const canvas = document.createElement('canvas');
        canvas.width = THUMB_SIZE * THUMB_DPR;
        canvas.height = THUMB_SIZE * THUMB_DPR;
        const ctx = canvas.getContext('2d');

        ctx.fillStyle = '#f5f5f5';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = false;

        const padding = THUMB_PADDING * THUMB_DPR;
        const drawW = canvas.width - padding * 2;
        const drawH = canvas.height - padding * 2;
        const cellSize = Math.min(drawW / width, drawH / height);
        const offsetX = padding + (drawW - cellSize * width) / 2;
        const offsetY = padding + (drawH - cellSize * height) / 2;
        const pixelSize = Math.max(1, Math.ceil(cellSize));

        for (const [key, cell] of cells) {
            const [x, y] = key.split(',').map(Number);
            const px = Math.floor(offsetX + (x - minX) * cellSize);
            const py = Math.floor(offsetY + (y - minY) * cellSize);
            ctx.fillStyle = TYPE_COLORS[cell.type] || DEFAULT_COLOR;
            ctx.fillRect(px, py, pixelSize, pixelSize);
        }
        return canvas.toDataURL('image/png');
    }

    async function loadThumbForMap(map, db) {
        if (!map || !map.id) return null;
        const base = idBase(map.id);
        const candidateIds = Array.from(new Set([
            map.id,
            base,
            'online-' + base,
            'local-online-' + base,
        ]));

        for (const cid of candidateIds) {
            const r = await thumbGet(db, cid);
            if (r && typeof r.dataUrl === 'string' && r.version === map.version) return r.dataUrl;
        }
        for (const cid of candidateIds) {
            const r = await thumbGet(db, cid);
            if (r && typeof r.dataUrl === 'string') return r.dataUrl;
        }
        const generated = generateThumbFromData(map);
        if (generated) {
            thumbPut(db, map.id, map.version, generated);
            return generated;
        }
        return null;
    }

    // ============================================================
    // Имена копий: база + числовой индекс
    // ============================================================
    function getBaseName(name) {
        const m = String(name).match(/^(.*?)\s+(\d+)$/);
        return m ? m[1] : String(name);
    }

    function nextCopyName(baseName, existingNames) {
        let n = 1;
        while (existingNames.has(`${baseName} ${n}`)) n++;
        return `${baseName} ${n}`;
    }

    async function collectUserMapNames(mode) {
        const names = new Set();
        try {
            if (mode === 'guest') {
                const all = await idbGetAllMapCache();
                for (const r of all) {
                    if (!r) continue;
                    if (!r.name || r.name.length === 0) continue;
                    if (!r.data || r.data.length === 0) continue;
                    names.add(r.name);
                }
            } else {
                const Routes = window.game?.Routes;
                if (!Routes) return names;
                const infos = await Routes.getMapsInfo();
                if (Array.isArray(infos)) {
                    for (const info of infos) {
                        if (info && typeof info.name === 'string' && info.name.length > 0) {
                            names.add(info.name);
                        }
                    }
                }
            }
        } catch (e) {
            console.warn('[navigation] collectUserMapNames error:', e);
        }
        return names;
    }

    // ============================================================
    // Стили
    // ============================================================
    function ensureStyles() {
        if (document.querySelector('#nav-styles')) return;
        const style = document.createElement('style');
        style.id = 'nav-styles';
        style.textContent = `
            .ui-nav-panel {
                position: fixed; top: 0; bottom: 0; right: 0;
                width: 380px; max-width: 90vw;
                box-sizing: border-box;
                background: #fff;
                box-shadow: -4px 0 16px rgba(0,0,0,0.15);
                transform: translateX(100%);
                transition: transform 0.25s ease-out;
                z-index: 250;
                display: flex; flex-direction: column;
                font-family: 'Nunito', sans-serif;
            }
            .ui-nav-panel.open { transform: translateX(0); }

            .ui-nav-header {
                display: flex; align-items: center; justify-content: space-between;
                padding: 12px 16px; background: #3556a3; color: #fff;
                gap: 8px;
            }
            .ui-nav-title {
                font-size: 18px; font-weight: bold;
                white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
                flex: 1; min-width: 0;
            }
            .ui-nav-mode {
                font-size: 11px; padding: 3px 8px; border-radius: 10px;
                background: rgba(255,255,255,0.2);
                white-space: nowrap; cursor: help;
            }
            .ui-nav-mode.guest { background: rgba(255,180,0,0.35); }
            .ui-nav-mode.warn  { background: rgba(255,80,80,0.4); }
            .ui-nav-refresh, .ui-nav-close {
                background: transparent; border: none; color: #fff;
                font-size: 18px; cursor: pointer; padding: 2px 6px;
                border-radius: 4px;
                flex-shrink: 0;
            }
            .ui-nav-refresh { font-size: 16px; }
            .ui-nav-close   { font-size: 26px; line-height: 1; }
            .ui-nav-refresh:hover, .ui-nav-close:hover { background: rgba(255,255,255,0.15); }

            .ui-nav-list { flex: 1; overflow-y: auto; padding: 8px; }
            .ui-nav-empty {
                color: #999; text-align: center; padding: 40px 20px 10px; font-size: 14px;
            }
            .ui-nav-empty-hint {
                color: #bbb; text-align: center; padding: 0 20px 20px; font-size: 12px;
            }
            .ui-nav-empty-btn {
                display: block; margin: 8px auto 0;
                padding: 6px 12px; font-size: 12px;
                background: #3556a3; color: #fff;
                border: none; border-radius: 4px; cursor: pointer;
                font-family: inherit;
            }
            .ui-nav-empty-btn:hover { background: #213f85; }

            .ui-nav-item {
                display: flex; gap: 10px;
                padding: 10px; border-radius: 8px;
                border: 1px solid #e0e0e0; margin-bottom: 6px;
                background: #fafafa;
            }
            .ui-nav-item:hover { border-color: #3556a3; }
            .ui-nav-item.current {
                background: #fff7e0; border-color: #fa5;
            }
            .ui-nav-thumb {
                width: ${NAV_THUMB}px; height: ${NAV_THUMB}px;
                flex-shrink: 0;
                border-radius: 6px;
                background-color: #f0f0f0;
                background-size: cover;
                background-position: center;
                border: 1px solid #ddd;
            }
            .ui-nav-info {
                flex: 1; min-width: 0;
                display: flex; flex-direction: column;
            }
            .ui-nav-header-row {
                display: flex; align-items: flex-start; gap: 6px;
                margin-bottom: 6px;
            }
            .ui-nav-icons {
                display: flex; gap: 4px; flex-shrink: 0;
            }
            .ui-nav-icon-btn {
                width: 24px; height: 24px;
                display: flex; align-items: center; justify-content: center;
                background: transparent; border: none; border-radius: 4px;
                cursor: pointer; padding: 0;
                color: #888; font-size: 14px;
                transition: color 0.15s, background 0.15s;
            }
            .ui-nav-icon-btn:hover {
                color: #3556a3; background: #eef1f8;
            }
            .ui-nav-icon-btn.success { color: #2a9d2a; }
            .ui-nav-icon-btn.error   { color: #c62828; }
            .ui-nav-name {
                font-size: 14px; font-weight: bold; color: #222;
                word-wrap: break-word;
                margin-bottom: 6px;
                overflow: hidden;
                text-overflow: ellipsis;
                display: -webkit-box;
                -webkit-line-clamp: 2;
                -webkit-box-orient: vertical;
            }
            .ui-nav-id {
                font-size: 10px; color: #999;
                margin-bottom: 6px;
                font-family: monospace;
                overflow: hidden; text-overflow: ellipsis;
                white-space: nowrap;
            }
            .ui-nav-buttons {
                display: flex; gap: 6px; margin-top: auto;
            }
            .ui-nav-btn {
                flex: 1;
                padding: 6px 8px; border: none; border-radius: 5px;
                cursor: pointer; font-family: inherit; font-size: 12px;
                font-weight: bold; color: #fff;
            }
            .ui-nav-btn.open { background: #3556a3; }
            .ui-nav-btn.open:hover { background: #213f85; }
            .ui-nav-btn.merge { background: #4CAF50; }
            .ui-nav-btn.merge:hover { background: #388E3C; }
            .ui-nav-btn:disabled { background: #ccc; cursor: not-allowed; }

            @media (orientation: portrait) {
                .ui-nav-panel { width: 85vw; }
            }
        `;
        document.head.appendChild(style);
    }

    // ============================================================
    // Панель
    // ============================================================
    let navPanel = null;
    let navListEl = null;
    let navModeEl = null;
    let navCache = [];
    let navLoading = false;
    let navNavigating = false;
    let navDuplicating = false;
    let navRenderToken = 0;

    function updateModeBadge(mode) {
        if (!navModeEl) return;
        const stored = getStoredAuthMode();
        navModeEl.classList.remove('guest', 'warn');

        if (mode === 'guest') {
            navModeEl.textContent = '📴 ' + t('гость', 'guest');
            navModeEl.classList.add('guest');
            if (stored && stored !== 'guest') {
                navModeEl.classList.add('warn');
                navModeEl.title = t(
                    `Гостевой режим, но authMode = "${stored}"`,
                    `Guest mode, but authMode = "${stored}"`
                );
            } else {
                navModeEl.title = t('Гостевой режим (оффлайн)', 'Guest mode (offline)');
            }
        } else {
            navModeEl.textContent = '🌐 online';
            navModeEl.title = t('Онлайн-режим', 'Online mode');
            if (stored === 'guest') {
                navModeEl.classList.add('warn');
                navModeEl.title = t(
                    `Сервер: онлайн, но authMode = "guest"`,
                    `Server: online, but authMode = "guest"`
                );
            }
        }
    }

    function buildNavPanel() {
        if (navPanel) return navPanel;
        ensureStyles();
        const panel = document.createElement('div');
        panel.className = 'ui-nav-panel';
        panel.onpointerdown = e => e.stopPropagation();

        const header = document.createElement('div');
        header.className = 'ui-nav-header';

        const titleEl = document.createElement('span');
        titleEl.className = 'ui-nav-title';
        titleEl.textContent = t('🧭 Быстрый переход', '🧭 Quick navigation');
        header.appendChild(titleEl);

        navModeEl = document.createElement('span');
        navModeEl.className = 'ui-nav-mode';
        navModeEl.textContent = '…';
        header.appendChild(navModeEl);

        const refreshBtn = document.createElement('button');
        refreshBtn.className = 'ui-nav-refresh';
        refreshBtn.textContent = '⟳';
        refreshBtn.title = t('Обновить', 'Refresh');
        refreshBtn.onclick = () => refreshNavList(true, true);
        header.appendChild(refreshBtn);

        const closeBtn = document.createElement('button');
        closeBtn.className = 'ui-nav-close';
        closeBtn.textContent = '×';
        closeBtn.onclick = closeNavPanel;
        header.appendChild(closeBtn);

        panel.appendChild(header);

        const listEl = document.createElement('div');
        listEl.className = 'ui-nav-list';
        panel.appendChild(listEl);
        navListEl = listEl;

        document.body.appendChild(panel);
        navPanel = panel;
        return panel;
    }

    function toggleNavigation() {
        const panel = buildNavPanel();
        if (panel.classList.contains('open')) { closeNavPanel(); return; }
        document.querySelectorAll('.ui-history-panel.open, .ui-files-panel.open')
            .forEach(p => p.classList.remove('open'));
        if (typeof window.__laExitDiffMode === 'function') window.__laExitDiffMode();
        panel.classList.add('open');

        if (navCache.length > 0) {
            renderNavList(navCache, getCurrentMapId());
            updateModeBadge(navMode || getCurrentMode());
        } else {
            renderLoading();
        }
        refreshNavList(false, true);
    }

    function closeNavPanel() {
        if (navPanel) navPanel.classList.remove('open');
    }

    function renderLoading() {
        if (!navListEl) return;
        navListEl.innerHTML = '';
        const empty = document.createElement('div');
        empty.className = 'ui-nav-empty';
        empty.textContent = t('Загрузка…', 'Loading…');
        navListEl.appendChild(empty);
    }

    function renderNavList(maps, currentId, totalInCache) {
        if (!navListEl) return;
        navRenderToken++;
        const myToken = navRenderToken;

        navListEl.innerHTML = '';

        if (!maps || maps.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'ui-nav-empty';
            empty.textContent = (navMode === 'guest')
                ? t('Нет локальных карт', 'No local maps')
                : t('Нет карт', 'No maps');
            navListEl.appendChild(empty);
            if (typeof totalInCache === 'number' && totalInCache > 0) {
                const hint = document.createElement('div');
                hint.className = 'ui-nav-empty-hint';
                hint.textContent = t(
                    `Записей в mapCache: ${totalInCache}.`,
                    `Records in mapCache: ${totalInCache}.`
                );
                navListEl.appendChild(hint);
            }
            return;
        }

        const thumbTargets = [];

        for (const m of maps) {
            const item = document.createElement('div');
            item.className = 'ui-nav-item';
            if (m.id === currentId) item.classList.add('current');

            const thumbEl = document.createElement('div');
            thumbEl.className = 'ui-nav-thumb';
            item.appendChild(thumbEl);

            const infoEl = document.createElement('div');
            infoEl.className = 'ui-nav-info';

            // ---- Верхняя строка: имя + иконки ----
            const headerRow = document.createElement('div');
            headerRow.className = 'ui-nav-header-row';

            const nameEl = document.createElement('div');
            nameEl.className = 'ui-nav-name';
            nameEl.style.flex = '1';
            nameEl.style.marginBottom = '0';
            nameEl.textContent = m.name || t('Без названия', 'Untitled');
            headerRow.appendChild(nameEl);

            const iconsEl = document.createElement('div');
            iconsEl.className = 'ui-nav-icons';

            // Копировать ссылку
            const linkBtn = document.createElement('button');
            linkBtn.className = 'ui-nav-icon-btn';
            linkBtn.title = t('Копировать ссылку', 'Copy link');
            linkBtn.innerHTML = '🔗';
            linkBtn.onclick = async (e) => {
                e.stopPropagation();
                const url = `${window.location.protocol}//${window.location.host}/map-${m.id}`;
                const ok = await copyToClipboard(url);
                if (ok) {
                    linkBtn.classList.add('success');
                    linkBtn.innerHTML = '✓';
                    setTimeout(() => {
                        linkBtn.classList.remove('success');
                        linkBtn.innerHTML = '🔗';
                    }, 1200);
                } else {
                    prompt(t('Скопируйте ссылку:', 'Copy link:'), url);
                }
            };
            iconsEl.appendChild(linkBtn);

            // Дублировать
            const dupBtn = document.createElement('button');
            dupBtn.className = 'ui-nav-icon-btn';
            dupBtn.title = t('Дублировать карту', 'Duplicate map');
            dupBtn.innerHTML = '⧉';
            dupBtn.onclick = (e) => {
                e.stopPropagation();
                if (typeof window.__laDuplicateMap === 'function') {
                    window.__laDuplicateMap(m.id);
                }
            };
            iconsEl.appendChild(dupBtn);

            headerRow.appendChild(iconsEl);
            infoEl.appendChild(headerRow);

            // ---- ID ----
            const idEl = document.createElement('div');
            idEl.className = 'ui-nav-id';
            idEl.textContent = m.__laQuadSet
                ? t('4 части · ', '4 parts · ') + m.id
                : m.id;
            idEl.title = m.id;
            infoEl.appendChild(idEl);

            // ---- Кнопки действий ----
            const btnRow = document.createElement('div');
            btnRow.className = 'ui-nav-buttons';

            const openBtn = document.createElement('button');
            openBtn.className = 'ui-nav-btn open';
            openBtn.textContent = t('Открыть', 'Open');
            openBtn.disabled = (m.id === currentId);
            openBtn.onclick = e => { e.stopPropagation(); openMapFromNav(m); };
            btnRow.appendChild(openBtn);

            const mergeBtn = document.createElement('button');
            mergeBtn.className = 'ui-nav-btn merge';
            mergeBtn.textContent = t('Добавить', 'Add');
            mergeBtn.disabled = (m.id === currentId);
            mergeBtn.onclick = e => { e.stopPropagation(); mergeMapIntoCurrent(m); };
            btnRow.appendChild(mergeBtn);

            infoEl.appendChild(btnRow);
            item.appendChild(infoEl);
            navListEl.appendChild(item);

            thumbTargets.push({ map: m, el: thumbEl });
        }

        fillThumbs(thumbTargets, myToken);
    }

    async function copyToClipboard(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            try { await navigator.clipboard.writeText(text); return true; }
            catch (e) { /* fallback */ }
        }
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            ta.style.left = '-9999px';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return ok;
        } catch (e) { return false; }
    }
	
	
    async function fillThumbs(targets, token) {
        let db;
        try { db = await getThumbDb(); }
        catch (e) { console.warn('[navigation] thumbnails db open failed:', e); return; }

        const queue = targets.slice();
        const workers = [];
        const CONCURRENCY = 4;

        async function worker() {
            while (queue.length > 0) {
                if (token !== navRenderToken) return;
                const item = queue.shift();
                if (!item) return;
                try {
                    const url = await loadThumbForMap(item.map, db);
                    if (token !== navRenderToken) return;
                    if (url && item.el.isConnected) {
                        item.el.style.backgroundImage = `url(${url})`;
                    }
                } catch (e) {
                    console.warn('[navigation] thumb for', item.map.id, 'failed:', e);
                }
            }
        }

        for (let i = 0; i < CONCURRENCY; i++) workers.push(worker());
        await Promise.all(workers);
    }

    async function refreshNavList(showSpinner, forceMode) {
        if (navLoading) return;
        navLoading = true;
        try {
            if (showSpinner && navListEl) renderLoading();

            const mode = await detectMode(forceMode || false);
            updateModeBadge(mode);

            let result = { maps: [], totalInCache: 0 };
            let attempts = 0;
            while (attempts < 3) {
                try {
                    result = (mode === 'guest')
                        ? await loadGuestMaps()
                        : await loadOnlineMaps();
                } catch (e) {
                    console.warn('[navigation] load maps error:', e);
                    result = { maps: [], totalInCache: 0 };
                }
                const lang = getLanguage();
                result.maps.sort((a, b) => (a.name || '').localeCompare(b.name || '', lang));
                if (window.__laQuadrants && typeof window.__laQuadrants.groupMaps === 'function') {
                    try {
                        result.maps = window.__laQuadrants.groupMaps(result.maps, mode);
                        result.maps.sort((a, b) => (a.name || '').localeCompare(b.name || '', lang));
                    } catch (e) {
                        console.warn('[navigation] groupMaps failed:', e);
                    }
                }
                if (result.maps.length > 0) break;
                attempts++;
                await new Promise(r => setTimeout(r, 400 * attempts));
            }
            navCache = result.maps;
            renderNavList(result.maps, getCurrentMapId(), result.totalInCache);
        } finally {
            navLoading = false;
        }
    }

    // ============================================================
    // Открытие карты
    // ============================================================
    // Игра не умеет переходить из gamePage сразу в другой gamePage.
    // Её goToGame() вызывает removePages() БЕЗ await; внутри removePages
    // сидит `await gamePage.dispose()`, а после его завершения делает
    // `this.gamePage = null` — но к тому моменту goToGame уже создал новый
    // gamePage, и эта строка обнуляет ссылку на живой объект. В итоге
    // канвас новой карты не удаляется при выходе в меню.
    // Поэтому мы сами дожидаемся dispose текущего gamePage, обнуляем ссылку
    // и только потом зовём goToGame — тогда removePages отработает
    // синхронно и не тронет уже новый объект.
    async function openMapFromNav(mapInfo) {
        if (navNavigating) return;
        navNavigating = true;
        try {
            closeNavPanel();
            const nav = window.game?.navigation;
            if (!nav) return;

            if (!mapInfo.data || mapInfo.data === 'AAAAAA==') {
                if (!confirm(t('Данные карты ещё не загружены. Открыть всё равно?',
                                'Map data not loaded yet. Open anyway?'))) return;
            }

            if (nav.gamePage) {
                try { await nav.gamePage.dispose(); }
                catch (e) { console.warn('[navigation] gamePage.dispose error:', e); }
                nav.gamePage = null;
            }

            nav.goToGame('go', mapInfo);
        } finally {
            navNavigating = false;
        }
    }

    // ============================================================
    // Слияние
    // ============================================================

    async function mergeMapIntoCurrent(sourceMap) {
        const game = window.game?.navigation?.gamePage?.game;
        if (!game) { alert(t('Игра не загружена.', 'Game not loaded.')); return; }
        if (!sourceMap.data || sourceMap.data === 'AAAAAA==') {
            alert(t('Исходная карта пуста или ещё не загружена.',
                    'Source map is empty or not loaded.'));
            return;
        }

        // ---- 1. Парсим источник через встроенный load игры ----
        // Это гарантирует, что формат полностью совпадает с тем, что
        // пишет window.game.save() — никаких рассинхронов байтов.
        let sourceBytes;
        try {
            sourceBytes = base64ToU8(sourceMap.data);
        } catch (e) {
            alert(t('Не удалось разобрать карту: ' + e.message,
                    'Failed to parse map: ' + e.message));
            return;
        }

        const GameMapCtor = game.gameMap.constructor;
        const tempMap = new GameMapCtor();
        try {
            window.game.load(tempMap, sourceBytes);
        } catch (e) {
            alert(t('Не удалось загрузить карту: ' + e.message,
                    'Failed to load map: ' + e.message));
            return;
        }
        if (tempMap.chunks.size === 0) {
            alert(t('Исходная карта пуста.', 'Source map is empty.'));
            return;
        }

        // ---- 2. Собираем список клеток из tempMap ----
        const sourceCells = [];
        tempMap.chunks.forEach(chunk => {
            const cx = chunk.x;
            const cy = chunk.y;
            for (let ly = 0; ly < 16; ly++) {
                for (let lx = 0; lx < 16; lx++) {
                    const arrow = chunk.getArrow(lx, ly);
                    if (arrow.type !== 0) {
                        sourceCells.push({
                            x: cx * 16 + lx,
                            y: cy * 16 + ly,
                            type: arrow.type,
                            rotation: arrow.rotation,
                            flipped: arrow.flipped,
                        });
                    }
                }
            }
        });
        if (sourceCells.length === 0) {
            alert(t('Исходная карта пуста.', 'Source map is empty.'));
            return;
        }

        // ---- 3. Проверяем конфликты ----
        const conflicts = [];
        for (const c of sourceCells) {
            const ex = game.gameMap.getArrow(c.x, c.y);
            if (ex && ex.type !== 0) conflicts.push([c.x, c.y]);
        }
        if (conflicts.length > 0) {
            const [cx, cy] = conflicts[0];
            alert(t(
                `Карту можно добавить только в свободные клетки.\n` +
                `Занято клеток: ${conflicts.length}.\n` +
                `Пример занятой клетки: (${cx}, ${cy}).`,
                `This map can only be added to free cells.\n` +
                `Occupied cells: ${conflicts.length}.\n` +
                `Example of an occupied cell: (${cx}, ${cy}).`
            ));
            return;
        }

        if (!confirm(t(
            `Добавить карту «${sourceMap.name}» к текущей?\n` +
            `Будет добавлено ${sourceCells.length} клеток.`,
            `Add map "${sourceMap.name}" to the current one?\n` +
            `This will add ${sourceCells.length} cells.`
        ))) return;
        // ---- 4. Применяем НАПРЯМУЮ к объектам Arrow ----
        // Не используем setArrowType/rotation/flipped: у них в минифицированном
        // bundle.js баг с shadowing переменной `s` в setArrowRotation и
        // setArrowFlipped — в a.rotation может попасть объект вместо числа.
        // Пишем поля так же, как это делает сама игра в load(): напрямую.
        const compat = window.__laGameCompat;
        if (compat && typeof compat.beginGraphLoading === 'function') {
            compat.beginGraphLoading(game.gameMap);
        }
        for (const c of sourceCells) {
            const chunk = game.gameMap.getOrCreateChunkByArrowCoordinates(c.x, c.y);
            const lx = c.x - chunk.x * 16;
            const ly = c.y - chunk.y * 16;
            const arrow = chunk.getArrow(lx, ly);

            arrow.type = c.type;
            arrow.rotation = c.rotation;
            arrow.flipped = c.flipped;
            arrow.signal = 0;
            arrow.signalsCount = 0;
            arrow.canBeEdited = true;
            if (compat && typeof compat.notifyArrowState === 'function') {
                compat.notifyArrowState(game.gameMap, arrow, chunk, c.x, c.y);
            }

            chunk.setUpdated();
            chunk.markRenderDirty();
        }
        if (compat && typeof compat.endGraphLoading === 'function') {
            compat.endGraphLoading(game.gameMap);
        }

        // Чистим пустые чанки на всякий случай: если исходник дал 0 клеток
        // в каком-то чанке — этот чанк не должен попасть в save().
        const emptyChunks = [];
        game.gameMap.chunks.forEach(chunk => {
            if (chunk.isEmpty()) emptyChunks.push(chunk);
        });
        for (const chunk of emptyChunks) {
            game.gameMap.clearChunkIfEmpty(chunk);
        }

        game.screenUpdated = true;
        closeNavPanel();
    }	
	
    // ============================================================
    // Дублирование
    // ============================================================
    async function duplicateMap(mapId) {
        if (navDuplicating) return;
        navDuplicating = true;
        try {
            const quadEntry = navCache.find(x => x.id === mapId);
            if (quadEntry && quadEntry.__laQuadSet && window.__laQuadrants &&
                typeof window.__laQuadrants.duplicateQuadSet === 'function') {
                const handled = await window.__laQuadrants.duplicateQuadSet(quadEntry);
                if (handled) return;
            }
            const ArrowsDB = window.game?.ArrowsDB;
            const Routes = window.game?.Routes;
            if (!ArrowsDB) {
                alert(t('ArrowsDB не найден.', 'ArrowsDB not found.'));
                return;
            }

            console.log('[navigation] duplicate: mapId =', mapId);

            // ----- 1. Ищем источник по всем вариантам id -----
            const base = idBase(mapId);
            const candidateIds = Array.from(new Set([
                mapId,
                base,
                'online-' + base,
                'local-online-' + base,
            ]));

            let source = null;
            for (const cid of candidateIds) {
                const r = await readOneFromMapCache(ArrowsDB, cid);
                if (r && r.data && r.data.length > 0 &&
                    r.name && r.name.trim().length > 0) {
                    source = r;
                    console.log('[navigation] source via', cid,
                                '| name =', r.name,
                                '| data.length =', r.data.length);
                    break;
                }
            }
            if (!source) {
                for (const cid of candidateIds) {
                    const r = await readOneFromMapCache(ArrowsDB, cid);
                    if (r && r.data && r.data.length > 0) {
                        source = r;
                        console.log('[navigation] source via', cid, '(no name)');
                        break;
                    }
                }
            }
            if (!source) {
                const m = navCache.find(x => x.id === mapId || idBase(x.id) === base);
                if (m && m.data && m.data.length > 0) {
                    source = {
                        id: m.id,
                        name: m.name || '',
                        data: m.data,
                        version: m.version,
                        isPublic: !!m.isPublic,
                        tags: Array.isArray(m.tags) ? m.tags : [],
                    };
                    console.log('[navigation] source from navCache');
                }
            }

            if (!source || !source.data || source.data.length === 0) {
                console.warn('[navigation] source not found for', mapId);
                for (const cid of candidateIds) {
                    const r = await readOneFromMapCache(ArrowsDB, cid);
                    console.log('  ', cid, '→',
                        r ? { name: r.name, dataLen: (r.data || '').length } : null);
                }
                alert(t(
                    'Нет данных карты для копирования. Попробуйте открыть её один раз.',
                    'No map data to copy. Try opening it once.'
                ));
                return;
            }

            const mode = await detectMode(false);
            const sourceName = (source.name && source.name.trim()) || 'Untitled';
            const baseName = getBaseName(sourceName);
            const existingNames = await collectUserMapNames(mode);
            const copyName = nextCopyName(baseName, existingNames);

            console.log('[navigation] copyName =', copyName, '| mode =', mode);

            if (mode === 'online' && window.__laQuadrants &&
                typeof window.__laQuadrants.ensureMapSlots === 'function') {
                const ok = await window.__laQuadrants.ensureMapSlots(1, mode);
                if (!ok) return;
            }

            // ----- 2. Создаём копию -----
            if (mode === 'guest') {
                const all = await idbGetAllMapCache();
                const used = new Set();
                for (const r of all) {
                    const k = r && r.id;
                    if (typeof k !== 'string') continue;
                    if (!k.startsWith('local-')) continue;
                    if (k.startsWith('local-online-')) continue;
                    const rest = k.slice(6);
                    const n = parseInt(rest, 10);
                    if (!isNaN(n) && String(n) === rest) used.add(n);
                }
                let newN = 1;
                while (used.has(newN)) newN++;
                const newId = 'local-' + newN;

                const record = {
                    id: newId,
                    name: copyName,
                    data: source.data,
                    version: 1,
                    isPublic: false,
                    tags: Array.isArray(source.tags) ? [...source.tags] : [],
                };

                console.log('[navigation] writing', newId, '| name =', copyName);
                await idbPutMapCache(record);

                const check = await idbGetMapCache(newId);
                if (!check || check.data !== source.data) {
                    console.error('[navigation] read-back mismatch:', check);
                    alert(t(
                        'Не удалось сохранить копию в базу. Попробуйте ещё раз.',
                        'Failed to save copy to DB. Try again.'
                    ));
                    return;
                }
                console.log('[navigation] copy verified:', newId, '| reload');
                location.reload();
            } else {
                if (!Routes) {
                    alert(t('Routes не найден.', 'Routes not found.'));
                    return;
                }
                const newMap = await new Promise((resolve, reject) => {
                    try { Routes.createMap(resolve); }
                    catch (e) { reject(e); }
                });
                if (!newMap || !newMap.id) throw new Error('createMap failed');

                newMap.name = copyName;
                newMap.tags = Array.isArray(source.tags) ? [...source.tags] : [];
                newMap.isPublic = false;

                const saveStatus = await Routes.saveMap(newMap.id, source.data);
                console.log('[navigation] saveMap status:', saveStatus);

                if (saveStatus === 413) {
                    alert(t(
                        `Не удалось скопировать данные: карта слишком большая ` +
                        `(${Math.round(source.data.length / 1024)} КБ base64).`,
                        `Failed to copy: map is too large ` +
                        `(${Math.round(source.data.length / 1024)} KB base64).`
                    ));
                } else if (saveStatus !== 200) {
                    alert(t(
                        `Сервер вернул статус ${saveStatus} при сохранении данных.`,
                        `Server returned status ${saveStatus} while saving data.`
                    ));
                }

                await new Promise(res => {
                    try { Routes.saveMapInfo(newMap, () => res()); }
                    catch (e) { res(); }
                });

                await idbPutMapCache({
                    id: newMap.id,
                    name: copyName,
                    data: source.data,
                    version: 1,
                    isPublic: false,
                    tags: newMap.tags,
                }).catch(() => {});

                console.log('[navigation] server copy:', newMap.id, copyName);
                location.reload();
            }
        } catch (e) {
            console.error('[navigation] duplicateMap error:', e);
            alert(t('Ошибка дублирования: ' + e.message,
                    'Duplicate error: ' + e.message));
        } finally {
            navDuplicating = false;
        }
    }

    // --- Экспорт API ---
    window.__laToggleNavigation = toggleNavigation;
    window.__laCloseNavigation = closeNavPanel;
    window.__laDuplicateMap = duplicateMap;

    // --- Инициализация ---
    function init() {
        ensureStyles();
        // Прогреваем соединения с БД заранее, чтобы первое открытие панели
        // не тратило время на indexedDB.open().
        idbOpenArrows().catch(() => {});
        getThumbDb().catch(() => {});
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    console.log('[navigation.js] loaded');
})();