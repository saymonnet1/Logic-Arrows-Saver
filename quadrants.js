// quadrants.js — поддержка больших карт, разбитых на 4 квадранта
//
// Карта хранится в игре как 4 отдельные карты с именами _Q1_<base>,
// _Q2_<base>, _Q3_<base>, _Q4_<base>. Мод открывает их вместе, а при
// сохранении снова делит общую карту на 4 части.
(function() {
    'use strict';

    const QUAD_LIMIT = 2000000; // client-side limit in Routes.saveMap (base64 chars)
    // Ограничение количества карт на аккаунт на веб-сервере. В клиенте игры
    // число не задано; по наблюдениям это 30 (иногда называют 32). Берём 30
    // как безопасное значение. Если сервер разрешает больше — увеличьте.
    const ONLINE_MAP_LIMIT = 30;
    const MARKERS = { 1: '_Q1_', 2: '_Q2_', 3: '_Q3_', 4: '_Q4_' };
    const MAX_BASE_LEN = 28; // 32 - length of "_Q1_"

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

    function parseQuadName(name) {
        if (typeof name !== 'string') return null;
        for (let q = 1; q <= 4; q++) {
            const m = MARKERS[q];
            if (name.startsWith(m)) {
                return { q, base: name.slice(m.length) };
            }
        }
        return null;
    }
    function isQuadName(name) { return !!parseQuadName(name); }
    function makeQuadName(base, q) { return MARKERS[q] + base; }

    // Координаты чанков 16x16; граница нуля проходит по границе чанков.
    // Q1: x>=0,y>=0 | Q2: x<0,y>=0 | Q3: x<0,y<0 | Q4: x>=0,y<0
    function quadrantOfChunk(cx, cy) {
        const right = cx >= 0;
        const bottom = cy >= 0;
        if (right && bottom) return 1;
        if (!right && bottom) return 2;
        if (!right && !bottom) return 3;
        return 4;
    }

    // ============================================================
    // Режим online / guest
    // ============================================================
    let modeCache = null;
    let modeTime = 0;
    let modePromise = null;
    const MODE_TTL = 5000;

    async function detectMode(force) {
        const now = Date.now();
        if (!force && modeCache && (now - modeTime) < MODE_TTL) return modeCache;
        if (modePromise) return modePromise;

        modePromise = (async () => {
            const stored = localStorage.getItem('authMode');
            let mode = null;
            if (stored === 'guest') {
                mode = 'guest';
            } else if (window.game?.Routes && typeof window.game.Routes.checkConnection === 'function') {
                try {
                    mode = (await window.game.Routes.checkConnection()) ? 'online' : 'guest';
                } catch (e) {
                    mode = null;
                }
            }
            if (mode === null) mode = stored === 'guest' ? 'guest' : 'online';
            modeCache = mode;
            modeTime = Date.now();
            return mode;
        })();

        try { return await modePromise; }
        finally { modePromise = null; }
    }

    // ============================================================
    // Хуки и активный набор
    // ============================================================
    let installed = false;
    let openGeneration = 0;
    let activeSet = null;
    let splitBusy = false;
    let reconcileStarted = false;

    let originalGoToGame = null;
    let originalRoutesSaveMap = null;
    let originalRoutesSaveMapInfo = null;
    let originalArrowsWrite = null;

    function getNav() { return window.game?.navigation; }
    function getGamePage() { return getNav()?.gamePage; }
    function getGame() { return getGamePage()?.game; }

    function makeSet(base, byQ, mode, currentQ) {
        const set = {
            base,
            displayName: base,
            mode,
            byQ: {},
            ids: {},
            byId: {},
            partData: {},
            complete: true,
            missing: [],
            currentQ: currentQ || 1,
            currentId: null,
            publicWarned: false,
        };
        for (let q = 1; q <= 4; q++) {
            const info = byQ[q];
            if (!info || !info.id) {
                set.complete = false;
                set.missing.push(q);
                continue;
            }
            set.byQ[q] = info;
            set.ids[q] = info.id;
            set.byId[info.id] = q;
            if (typeof info.data === 'string') set.partData[q] = info.data;
        }
        return set;
    }

    function activeSetForId(id) {
        if (!activeSet || !id) return null;
        const q = activeSet.byId[id];
        if (!q) return null;
        return { set: activeSet, q };
    }

    async function getCacheRecord(id) {
        try { return await window.game.ArrowsDB.read('mapCache', id); }
        catch (e) { return null; }
    }

    async function getEntries(mode) {
        if (mode === 'guest') {
            const keys = await window.game.ArrowsDB.getAllKeys('mapCache');
            const ids = (keys || []).filter(k => typeof k === 'string' && k.startsWith('local-'));
            const records = await Promise.all(ids.map(id => getCacheRecord(id)));
            return records.filter(Boolean);
        }
        try {
            const infos = await window.game.Routes.getMapsInfo();
            return Array.isArray(infos) ? infos : [];
        } catch (e) {
            console.warn('[quadrants] getMapsInfo failed:', e);
            return [];
        }
    }

    // Загружает набор по базовому имени. Для online добирает отсутствующие
    // данные через Routes.getMaps, для guest данные уже в mapCache.
    async function loadSet(base, mode, clickedInfo, clickedQ) {
        if (!base) return null;
        const entries = await getEntries(mode);
        const byQ = {};
        const duplicates = [];

        for (const entry of entries) {
            const parsed = parseQuadName(entry && entry.name);
            if (!parsed || parsed.base !== base) continue;
            const q = parsed.q;
            const prev = byQ[q];
            if (!prev || (entry.version || 0) > (prev.version || 0)) {
                if (prev) duplicates.push(q);
                byQ[q] = entry;
            } else {
                duplicates.push(q);
            }
        }

        if (clickedInfo && clickedInfo.id) {
            const p = parseQuadName(clickedInfo.name);
            const q = p ? p.q : clickedQ;
            if (q && (!byQ[q] || byQ[q].id === clickedInfo.id)) {
                const merged = Object.assign({}, byQ[q] || {}, clickedInfo);
                byQ[q] = merged;
            }
        }

        if (duplicates.length) {
            console.warn('[quadrants] несколько карт с одним квадрантом/именем:', base, duplicates);
        }

        // Добираем данные для online-карт.
        if (mode === 'online') {
            const missing = [];
            for (let q = 1; q <= 4; q++) {
                const info = byQ[q];
                if (!info) continue;
                if (typeof info.data === 'string' && info.data.length > 0) continue;

                const cached = await getCacheRecord(info.id);
                if (cached && typeof cached.data === 'string' && cached.data.length > 0 &&
                    (typeof cached.version !== 'number' || typeof info.version !== 'number' ||
                     cached.version >= info.version)) {
                    info.data = cached.data;
                } else {
                    missing.push(info.id);
                }
            }

            if (missing.length > 0) {
                try {
                    const loaded = await window.game.Routes.getMaps(missing);
                    if (Array.isArray(loaded)) {
                        for (const item of loaded) {
                            if (!item || typeof item.id !== 'string') continue;
                            for (let q = 1; q <= 4; q++) {
                                if (byQ[q] && byQ[q].id === item.id) {
                                    if (typeof item.data === 'string') byQ[q].data = item.data;
                                    if (typeof item.version === 'number') byQ[q].version = item.version;
                                    if (typeof item.name === 'string') byQ[q].name = item.name;
                                    if (typeof item.isPublic === 'boolean') byQ[q].isPublic = item.isPublic;
                                    if (Array.isArray(item.tags)) byQ[q].tags = item.tags;
                                }
                            }
                        }
                    }
                } catch (e) {
                    console.warn('[quadrants] getMaps failed:', e);
                }
            }
        }

        const set = makeSet(base, byQ, mode, clickedQ || 1);
        // Данные незагруженных частей считаем отсутствующими.
        for (let q = 1; q <= 4; q++) {
            if (set.byQ[q] && !(typeof set.byQ[q].data === 'string')) {
                set.complete = false;
                if (!set.missing.includes(q)) set.missing.push(q);
            }
        }
        return set;
    }

    // ============================================================
    // Разбиение и сборка
    // ============================================================
    function splitGameMap(game) {
        const full = game?.gameMap;
        if (!full || !full.chunks) throw new Error('Game map is not loaded');
        const Ctor = full.constructor;
        const temps = [null, null, null, null, null];

        for (let q = 1; q <= 4; q++) {
            const tmp = new Ctor();
            tmp.chunks = new Map();
            temps[q] = tmp;
        }

        full.chunks.forEach((chunk, key) => {
            const q = quadrantOfChunk(chunk.x, chunk.y);
            temps[q].chunks.set(key, chunk);
        });

        const parts = {};
        for (let q = 1; q <= 4; q++) {
            const bytes = window.game.save(temps[q]);
            const data = window.game.Utils.arrayBufferToBase64(bytes);
            parts[q] = { data, size: data.length, bytes: bytes.byteLength || bytes.length || 0 };
        }
        return parts;
    }

    function combinedBase64(game) {
        const bytes = window.game.save(game.gameMap);
        return window.game.Utils.arrayBufferToBase64(bytes);
    }

    function loadIntoMap(map, data) {
        if (!map || typeof data !== 'string' || data.length === 0 || data === 'AAAAAA==') return;
        try {
            window.game.load(map, base64ToU8(data));
        } catch (e) {
            console.warn('[quadrants] failed to load part:', e);
        }
    }

    function loadPartIntoGame(game, data) {
        if (!game) return;
        loadIntoMap(game.gameMap, data);
    }

    // Собирает данные четырёх частей в одну v0-строку.
    // Используется для превью, слияния и дублирования набора.
    function assembleSetData(byQ) {
        const game = getGame();
        if (!game) return null;
        const Ctor = game.gameMap.constructor;
        const tmp = new Ctor();
        for (let q = 1; q <= 4; q++) {
            if (byQ[q] && byQ[q].data) loadIntoMap(tmp, byQ[q].data);
        }
        const bytes = window.game.save(tmp);
        return window.game.Utils.arrayBufferToBase64(bytes);
    }

    function collectCells(game, withState) {
        const cells = [];
        const map = game?.gameMap;
        if (!map || !map.chunks) return cells;
        map.chunks.forEach(chunk => {
            const baseX = chunk.x * 16;
            const baseY = chunk.y * 16;
            for (let y = 0; y < 16; y++) {
                for (let x = 0; x < 16; x++) {
                    const a = chunk.getArrow(x, y);
                    if (!a || a.type === 0) continue;
                    if (withState) {
                        cells.push({
                            x: baseX + x, y: baseY + y,
                            type: a.type, rotation: a.rotation, flipped: a.flipped
                        });
                    } else {
                        cells.push({ x: baseX + x, y: baseY + y, type: a.type });
                    }
                }
            }
        });
        return cells;
    }

    function getBounds(cells) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const c of cells) {
            if (c.x < minX) minX = c.x;
            if (c.x > maxX) maxX = c.x;
            if (c.y < minY) minY = c.y;
            if (c.y > maxY) maxY = c.y;
        }
        return { minX, minY, maxX, maxY };
    }

    function analyzeShift(cells, dx, dy) {
        const parts = [null, null, null, null, null].map(() => ({ chunks: new Map() }));
        for (const c of cells) {
            const x = c.x + dx, y = c.y + dy;
            const cx = Math.floor(x / 16), cy = Math.floor(y / 16);
            const q = quadrantOfChunk(cx, cy);
            const chunkKey = cx + ',' + cy;
            let chunk = parts[q].chunks.get(chunkKey);
            if (!chunk) {
                chunk = { types: new Map(), cells: 0 };
                parts[q].chunks.set(chunkKey, chunk);
            }
            chunk.cells++;
            chunk.types.set(c.type, (chunk.types.get(c.type) || 0) + 1);
        }

        const sizes = {};
        for (let q = 1; q <= 4; q++) {
            let bytes = 4; // version + chunk count
            parts[q].chunks.forEach(chunk => {
                bytes += 5 + 2 * chunk.types.size + 2 * chunk.cells;
            });
            const size = 4 * Math.ceil(bytes / 3);
            sizes[q] = { size, bytes, chunks: parts[q].chunks.size };
        }
        return sizes;
    }

    function candidateShifts(cells) {
        const b = getBounds(cells);
        const w = b.maxX - b.minX + 1;
        const h = b.maxY - b.minY + 1;
        const cx = -Math.floor((b.minX + b.maxX) / 2);
        const cy = -Math.floor((b.minY + b.maxY) / 2);
        const xs = new Set([cx, cx - Math.floor(w / 4), cx + Math.floor(w / 4)]);
        const ys = new Set([cy, cy - Math.floor(h / 4), cy + Math.floor(h / 4)]);
        const out = [];
        for (const dx of xs) for (const dy of ys) out.push({ dx, dy });
        return out;
    }

    function scoreShift(sizes, dx, dy) {
        let max = 0, fits = true;
        for (let q = 1; q <= 4; q++) {
            max = Math.max(max, sizes[q].size);
            if (sizes[q].size > QUAD_LIMIT) fits = false;
        }
        return { fits, max, sizes, dx, dy };
    }

    function findBestShift(game) {
        const cells = collectCells(game, false);
        if (cells.length === 0) return null;

        const b = getBounds(cells);
        const centerDx = -Math.floor((b.minX + b.maxX) / 2);
        const centerDy = -Math.floor((b.minY + b.maxY) / 2);

        // По умолчанию ставим карту по центру. Если при этом она уже
        // помещается в четыре лимита — не ищем другие варианты.
        const center = scoreShift(analyzeShift(cells, centerDx, centerDy), centerDx, centerDy);
        if (center.fits) return center;

        let best = center;
        for (const cand of candidateShifts(cells)) {
            const score = scoreShift(analyzeShift(cells, cand.dx, cand.dy), cand.dx, cand.dy);
            if (!best ||
                (score.fits && !best.fits) ||
                (score.fits === best.fits && score.max < best.max)) {
                best = score;
            }
        }
        return best;
    }

    function applyShift(game, dx, dy) {
        if (!game || (dx === 0 && dy === 0)) return;
        const cells = collectCells(game, true);
        const compat = window.__laGameCompat;
        if (compat && typeof compat.clearMapForRebuild === 'function') {
            compat.clearMapForRebuild(game.gameMap);
        } else {
            game.gameMap.clear();
        }
        if (game.selectedMap && typeof game.selectedMap.clear === 'function') {
            try { game.selectedMap.clear(); } catch (e) {}
        }
        if (compat && typeof compat.beginGraphLoading === 'function') {
            compat.beginGraphLoading(game.gameMap);
        }
        for (const c of cells) {
            const x = c.x + dx, y = c.y + dy;
            const chunk = game.gameMap.getOrCreateChunkByArrowCoordinates(x, y);
            const arrow = chunk.getArrow(x - chunk.x * 16, y - chunk.y * 16);
            arrow.type = c.type;
            arrow.rotation = c.rotation;
            arrow.flipped = c.flipped;
            arrow.signal = 0;
            arrow.signalsCount = 0;
            arrow.canBeEdited = true;
            if (compat && typeof compat.notifyArrowState === 'function') {
                compat.notifyArrowState(game.gameMap, arrow, chunk, x, y);
            }
            chunk.setUpdated();
            chunk.markRenderDirty();
        }
        if (compat && typeof compat.endGraphLoading === 'function') {
            compat.endGraphLoading(game.gameMap);
        }
        // Сдвиг меняет слишком много клеток — проще пересоздать историю.
        const gp = getGamePage();
        const h = gp?.history;
        if (h && Array.isArray(h.states)) {
            const Ctor = h.states[0]?.constructor;
            h.states = Ctor && Ctor.length === 0 ? [new Ctor()] : [];
            h.current = h.states.length - 1;
            h.lastChangeTime = 0;
        }
        game.screenUpdated = true;
    }

    function sizesLabel(sizes) {
        const kb = n => (n / 1024).toFixed(0) + ' КБ';
        return `Q1 ${kb(sizes[1].size)}, Q2 ${kb(sizes[2].size)}, ` +
               `Q3 ${kb(sizes[3].size)}, Q4 ${kb(sizes[4].size)}`;
    }

    function autoPlaceMessage(best) {
        return t(
            `Предлагается сдвинуть карту на (${best.dx}, ${best.dy}) клеток.\n` +
            `Размер частей: ${sizesLabel(best.sizes)}.\nПрименить?`,
            `Suggested shift: (${best.dx}, ${best.dy}) cells.\n` +
            `Part sizes: ${sizesLabel(best.sizes)}.\nApply?`
        );
    }

    async function offerAutoPlaceForOverflow() {
        const gp = getGamePage();
        if (!gp) return false;
        if (gp.__laQuadAutoOffered) return false;
        gp.__laQuadAutoOffered = true;

        const best = findBestShift(getGame());
        if (!best) return false;
        if (best.dx === 0 && best.dy === 0) return false;
        const apply = confirm(t(
            `Карта не помещается в лимит квадрантов (2 000 000 символов на часть).\n` +
            `Можно автоматически разместить карту по квадрантам.\n\n` +
            autoPlaceMessage(best),
            `The map does not fit the quadrant limit (2,000,000 chars per part).\n` +
            `The mod can place the map across quadrants automatically.\n\n` +
            autoPlaceMessage(best)
        ));
        if (!apply) return false;
        applyShift(getGame(), best.dx, best.dy);
        return true;
    }

    async function autoPlaceCurrentMap() {
        const game = getGame();
        if (!game) { alert(t('Игра не загружена.', 'Game not loaded.')); return false; }
        const best = findBestShift(game);
        if (!best) {
            alert(t('На карте нет клеток для размещения.', 'The map has no cells to place.'));
            return false;
        }
        if (best.dx === 0 && best.dy === 0) {
            alert(t(
                `Карта уже по центру квадрантов. Части: ${sizesLabel(best.sizes)}`,
                `The map is already centered. Parts: ${sizesLabel(best.sizes)}`
            ));
            return false;
        }
        if (!confirm(autoPlaceMessage(best))) return false;
        applyShift(game, best.dx, best.dy);
        startAxes();
        return true;
    }

    // ============================================================
    // Сохранение
    // ============================================================
    function isPartOversized(parts) {
        for (let q = 1; q <= 4; q++) {
            if (!parts[q] || parts[q].size > QUAD_LIMIT) return true;
        }
        return false;
    }

    function currentInfo(set) {
        return set?.byQ?.[set.currentQ] || null;
    }

    function syncSetData(set, parts) {
        for (let q = 1; q <= 4; q++) {
            set.partData[q] = parts[q].data;
        }
    }

    function updateNonCurrentVersions(set, parts, newVersion) {
        for (let q = 1; q <= 4; q++) {
            if (q === set.currentQ) continue;
            const info = set.byQ[q];
            if (!info) continue;
            info.version = newVersion;
            info.data = parts[q].data;
        }
    }

    function markerName(set, q) { return makeQuadName(set.base, q); }

    function partRecord(set, q, data, version) {
        const info = set.byQ[q] || {};
        return {
            id: info.id,
            name: markerName(set, q),
            data,
            version,
            isPublic: false,
            tags: Array.isArray(info.tags) ? info.tags : [],
        };
    }

    async function restorePartCache(set) {
        try {
            for (let q = 1; q <= 4; q++) {
                const info = set.byQ[q];
                if (!info || !set.partData[q]) continue;
                await originalArrowsWrite('mapCache',
                    partRecord(set, q, set.partData[q], info.version || 1));
            }
        } catch (e) {
            console.warn('[quadrants] restorePartCache failed:', e);
        }
    }

    async function savePartsOnline(set, parts) {
        const infos = set.byQ;
        const statuses = await Promise.all([1, 2, 3, 4].map(async q => {
            const info = infos[q];
            if (!info || !info.id) return 404;
            try {
                return await originalRoutesSaveMap(info.id, parts[q].data);
            } catch (e) {
                console.warn('[quadrants] saveMap failed for Q' + q + ':', e);
                return 500;
            }
        }));

        let firstError = 0;
        for (const s of statuses) {
            if (s !== 200) { firstError = s || 500; break; }
        }
        if (firstError) {
            await restorePartCache(set);
            return firstError;
        }

        // После успешной сетевой записи приводим mapCache в порядок:
        // Backend.saveMap до этого записал туда общую карту под одним id.
        const baseVersion = (currentInfo(set)?.version || 0) + 1;
        try {
            for (let q = 1; q <= 4; q++) {
                const info = infos[q];
                if (!info) continue;
                const v = (info.version || 0) + 1;
                await originalArrowsWrite('mapCache', partRecord(set, q, parts[q].data, v));
            }
        } catch (e) {
            console.warn('[quadrants] cache fix failed:', e);
        }

        syncSetData(set, parts);
        updateNonCurrentVersions(set, parts, baseVersion);
        return 200;
    }

    async function savePartsGuest(set, parts) {
        for (let q = 1; q <= 4; q++) {
            const info = set.byQ[q];
            if (!info) return 404;
            const v = (info.version || 0) + 1;
            await originalArrowsWrite('mapCache', partRecord(set, q, parts[q].data, v));
        }
        syncSetData(set, parts);
        updateNonCurrentVersions(set, parts, (currentInfo(set)?.version || 0) + 1);
        return 200;
    }

    // Онлайн-сохранение, вызванное Backend.saveMap.
    async function hookedRoutesSaveMap(id, data) {
        const found = activeSetForId(id);
        if (!found || activeSet.mode !== 'online') {
            return originalRoutesSaveMap(id, data);
        }
        const game = getGame();
        if (!game) return originalRoutesSaveMap(id, data);

        let parts = splitGameMap(game);
        if (isPartOversized(parts)) {
            const placed = await offerAutoPlaceForOverflow();
            if (!placed) return 413;
            parts = splitGameMap(game);
            if (isPartOversized(parts)) return 413;
            const combined = combinedBase64(game);
            setTimeout(() => {
                const gp = getGamePage();
                if (gp && gp.mapInfo === activeSet?.byQ?.[activeSet.currentQ]) {
                    gp.mapInfo.data = combined;
                }
            }, 0);
        }
        return savePartsOnline(activeSet, parts);
    }

    // Гостевое сохранение идёт через LocalRoutes -> ArrowsDB.write.
    async function hookedArrowsWrite(store, record) {
        if (store !== 'mapCache' || !record || typeof record.id !== 'string') {
            return originalArrowsWrite(store, record);
        }
        const found = activeSetForId(record.id);
        const isLocal = record.id.startsWith('local-');
        if (!found || !(activeSet.mode === 'guest' || isLocal)) {
            return originalArrowsWrite(store, record);
        }

        const { set, q } = found;
        const info = set.byQ[q];
        const p = parseQuadName(record.name);
        const newBase = p ? p.base : record.name;
        const nameChanged = typeof newBase === 'string' && newBase.length > 0 && newBase !== set.base;
        const publicChanged = !!record.isPublic;

        if (nameChanged || publicChanged) {
            return handleGuestInfo(set, q, record, newBase, publicChanged);
        }

        const game = getGame();
        if (!game) return originalArrowsWrite(store, record);

        let parts = splitGameMap(game);
        if (isPartOversized(parts)) {
            const placed = await offerAutoPlaceForOverflow();
            if (placed) {
                parts = splitGameMap(game);
                const combined = combinedBase64(game);
                setTimeout(() => {
                    const gp = getGamePage();
                    if (gp && gp.mapInfo === currentInfo(set)) gp.mapInfo.data = combined;
                }, 0);
            }
            if (isPartOversized(parts)) {
                // В гостевом режиме жёсткого серверного лимита нет:
                // сохраняем локально и предупреждаем.
                if (!set.oversizeWarned) {
                    set.oversizeWarned = true;
                    alert(t(
                        'Часть карты больше онлайн-лимита (2 000 000 символов).\n' +
                        'Локально она сохранена, но для загрузки в онлайн может не подойти.',
                        'A part is larger than the online limit (2,000,000 chars).\n' +
                        'It was saved locally, but it may not fit online.'
                    ));
                }
            }
        }
        return savePartsGuest(set, parts);
    }

    async function handleGuestInfo(set, q, record, newBase, publicChanged) {
        if (publicChanged) {
            alertPublicBlocked(set);
            record.isPublic = false;
        }
        if (typeof newBase === 'string') newBase = newBase.trim().slice(0, MAX_BASE_LEN);
        if (typeof newBase === 'string' && newBase.length > 0 && newBase !== set.base) {
            set.base = newBase;
            set.displayName = newBase;
            updateDocumentTitle(set.base);
        }
        const tags = Array.isArray(record.tags) ? record.tags : (set.byQ[q]?.tags || []);
        for (let qq = 1; qq <= 4; qq++) {
            const info = set.byQ[qq];
            if (!info) continue;
            const v = (info.version || 0) + 1;
            info.version = v;
            info.isPublic = false;
            info.tags = tags;
            info.name = qq === set.currentQ ? set.base : markerName(set, qq);
            await originalArrowsWrite('mapCache', partRecord(set, qq, set.partData[qq], v));
        }
        record.name = set.base;
        record.isPublic = false;
        revertPublicUI();
    }

    function updateDocumentTitle(base) {
        if (typeof base !== 'string' || !base) return;
        const title = typeof document.title === 'string' ? document.title : '';
        const suffix = title.includes('|') ? title.slice(title.indexOf('|')) : '';
        document.title = base + suffix;
    }

    function alertPublicBlocked(set) {
        if (set.publicWarned) return;
        set.publicWarned = true;
        alert(t(
            'Публичность для набора квадрантов отключена: все 4 части должны быть приватными.\n' +
            'Для передачи большой карты используйте экспорт .arrows или .json.',
            'Public sharing is disabled for quadrant sets: all 4 parts must be private.\n' +
            'Use .arrows or .json export to share a large map.'
        ));
    }

    // Набор квадрантов не поддерживает публичность. Если части уже были
    // публичными, принудительно выключаем public у всех четырёх.
    async function ensureSetPrivate(set) {
        let wasPublic = false;
        for (let q = 1; q <= 4; q++) {
            if (set.byQ[q] && set.byQ[q].isPublic) { wasPublic = true; break; }
        }
        if (!wasPublic) return;
        alertPublicBlocked(set);
        for (let q = 1; q <= 4; q++) {
            if (set.byQ[q]) set.byQ[q].isPublic = false;
        }
        if (set.mode === 'online') {
            await Promise.all([1, 2, 3, 4].map(q => new Promise(resolve => {
                const info = set.byQ[q];
                if (!info) { resolve(); return; }
                try {
                    originalRoutesSaveMapInfo({
                        id: info.id,
                        name: markerName(set, q),
                        isPublic: false,
                        tags: Array.isArray(info.tags) ? info.tags : [],
                    }, () => resolve());
                } catch (e) { resolve(); }
            })));
        } else {
            for (let q = 1; q <= 4; q++) {
                const info = set.byQ[q];
                if (!info) continue;
                try {
                    await originalArrowsWrite('mapCache',
                        partRecord(set, q, set.partData[q], info.version || 1));
                } catch (e) {}
            }
        }
        revertPublicUI();
    }

    function revertPublicUI() {
        setTimeout(() => {
            document.querySelectorAll('.ui-menu-public-checkbox').forEach(img => {
                img.src = 'res/icons/icon_public.svg';
            });
        }, 0);
    }

    // ============================================================
    // Открытие составной карты
    // ============================================================
    function disposeCurrentPage() {
        return new Promise(resolve => {
            const nav = getNav();
            if (!nav || !nav.gamePage) { resolve(); return; }
            const page = nav.gamePage;
            Promise.resolve().then(() => page.dispose()).then(() => {
                if (nav.gamePage === page) nav.gamePage = null;
                resolve();
            }).catch(e => {
                console.warn('[quadrants] gamePage.dispose error:', e);
                if (nav.gamePage === page) nav.gamePage = null;
                resolve();
            });
        });
    }

    function mergeSetIntoCurrent(set, currentQ) {
        const game = getGame();
        if (!game) return;
        for (let q = 1; q <= 4; q++) {
            if (q === currentQ) continue;
            const info = set.byQ[q];
            if (info) loadPartIntoGame(game, info.data);
        }
        const combined = combinedBase64(game);
        const gp = getGamePage();
        if (gp && gp.mapInfo) gp.mapInfo.data = combined;
        game.screenUpdated = true;
    }

    function hookedGoToGame(e, mapInfo) {
        const nav = getNav();
        if (!nav) return;
        const parsed = mapInfo ? parseQuadName(mapInfo.name) : null;
        const hinted = mapInfo && mapInfo.__laQuadSet ? mapInfo.__laQuadSet : null;

        if (!parsed && !hinted) {
            // Обычная карта. Если открыта составная, даём ей сохраниться,
            // затем сбрасываем режим квадрантов.
            if (!nav.gamePage) {
                activeSet = null;
                stopAxes();
                return originalGoToGame(e, mapInfo);
            }
            const gen = ++openGeneration;
            (async () => {
                await disposeCurrentPage();
                if (gen !== openGeneration) return;
                activeSet = null;
                stopAxes();
                originalGoToGame(e, mapInfo);
            })();
            return;
        }

        const gen = ++openGeneration;
        (async () => {
            const mode = hinted?.mode || (mapInfo && typeof mapInfo.id === 'string' && mapInfo.id.startsWith('local-')
                ? 'guest' : await detectMode(true));
            const base = parsed ? parsed.base : (hinted?.base || '');
            let set;
            if (hinted && hinted.byQ) {
                set = hinted;
            } else {
                set = await loadSet(base, mode, mapInfo, parsed ? parsed.q : 1);
            }
            if (gen !== openGeneration) return;

            if (!set || !set.complete) {
                const ok = confirm(t(
                    `Не все 4 части набора «${base}» найдены (нет: Q${(set?.missing || [1,2,3,4]).join(', Q')}).\n` +
                    'Открыть только выбранную карту?',
                    `Not all 4 parts of "${base}" were found (missing: Q${(set?.missing || [1,2,3,4]).join(', Q')}).\n` +
                    'Open only the selected map?'
                ));
                if (!ok) return;
                await disposeCurrentPage();
                if (gen !== openGeneration) return;
                activeSet = null;
                stopAxes();
                if (mapInfo) mapInfo.__laQuadReconciled = true;
                originalGoToGame(e, mapInfo);
                return;
            }

            await disposeCurrentPage();
            if (gen !== openGeneration) return;

            activeSet = set;
            let q = parsed ? parsed.q : 1;
            if (!parsed && mapInfo && mapInfo.id && set.byId[mapInfo.id]) {
                q = set.byId[mapInfo.id];
            } else if (!parsed && set.currentQ) {
                q = set.currentQ;
            }
            const openInfo = set.byQ[q];
            if (!openInfo) {
                activeSet = null;
                alert(t('Не удалось определить часть набора.', 'Failed to determine the set part.'));
                return;
            }
            set.currentQ = q;
            set.currentId = openInfo.id;
            openInfo.name = set.base;
            openInfo.isPublic = false;

            // Групповая запись уже содержит собранные данные — переоткрывать
            // и склеивать части не нужно.
            if (!parsed && mapInfo && typeof mapInfo.data === 'string') {
                openInfo.data = mapInfo.data;
            }

            originalGoToGame(e, openInfo);
            if (parsed || !mapInfo || typeof mapInfo.data !== 'string') {
                mergeSetIntoCurrent(set, q);
            } else {
                const combined = combinedBase64(getGame());
                const gp = getGamePage();
                if (gp && gp.mapInfo) gp.mapInfo.data = combined;
                getGame().screenUpdated = true;
            }
            startAxes();
            ensureSetPrivate(set).catch(e => console.warn('[quadrants] ensureSetPrivate:', e));
        })().catch(err => {
            console.error('[quadrants] open failed:', err);
            alert(t('Ошибка сборки карты: ', 'Failed to assemble map: ') + err.message);
        });
    }

    // Если карта с префиксом была открыта до установки хука.
    async function reconcileCurrentPage() {
        const nav = getNav();
        const gp = nav?.gamePage;
        if (!gp || !gp.mapInfo) return;
        if (activeSet) return;
        if (gp.mapInfo.__laQuadReconciled) return;
        const parsed = parseQuadName(gp.mapInfo.name);
        if (!parsed) {
            gp.mapInfo.__laQuadReconciled = true;
            return;
        }
        gp.mapInfo.__laQuadReconciled = true;
        const mode = gp.mapInfo.id && gp.mapInfo.id.startsWith('local-')
            ? 'guest' : await detectMode(true);
        const set = await loadSet(parsed.base, mode, gp.mapInfo, parsed.q);
        if (!set || !set.complete) {
            alert(t(
                'Карта открыта как одиночная: не найдены все 4 части набора ' + parsed.base + '.',
                'The map was opened as a single map: not all 4 parts of ' + parsed.base + ' were found.'
            ));
            return;
        }
        activeSet = set;
        set.currentQ = parsed.q;
        const info = set.byQ[parsed.q];
        set.currentId = info.id;
        info.name = set.base;
        gp.mapInfo = info;
        mergeSetIntoCurrent(set, parsed.q);
        startAxes();
        ensureSetPrivate(set).catch(e => console.warn('[quadrants] ensureSetPrivate:', e));
    }

    let noGameSince = 0;
    function startStaleCleanupWatcher() {
        setInterval(() => {
            const nav = getNav();
            if (!nav) return;
            if (!nav.gamePage) {
                if (!noGameSince) noGameSince = Date.now();
                else if (Date.now() - noGameSince > 2500) {
                    activeSet = null;
                    stopAxes();
                    noGameSince = 0;
                }
            } else {
                noGameSince = 0;
            }
        }, 1000);
    }

    function startReconcileWatcher() {
        if (reconcileStarted) return;
        reconcileStarted = true;
        let attempts = 0;
        const timer = setInterval(() => {
            attempts++;
            const nav = getNav();
            if (!nav) return;
            if (nav.gamePage && nav.gamePage.mapInfo) {
                if (isQuadName(nav.gamePage.mapInfo.name) && !activeSet) {
                    reconcileCurrentPage().catch(e => console.warn('[quadrants] reconcile:', e));
                } else if (!isQuadName(nav.gamePage.mapInfo.name)) {
                    clearInterval(timer);
                }
            }
            if (attempts > 120) clearInterval(timer);
        }, 1000);
    }

    // ============================================================
    // Оси квадрантов
    // ============================================================
    let axesEnabled = false;
    let axesCanvas = null;
    let axesRaf = null;
    let axesStyle = false;

    function ensureAxesStyles() {
        if (axesStyle) return;
        axesStyle = true;
        const style = document.createElement('style');
        style.id = 'quad-axes-styles';
        style.textContent = `
            .ui-quad-axes-canvas {
                position: fixed;
                pointer-events: none;
                z-index: 6;
            }
        `;
        document.head.appendChild(style);
    }

    function resizeAxesCanvas() {
        const gameCanvas = document.querySelector('canvas.cnv');
        if (!gameCanvas || !axesCanvas) return false;
        const rect = gameCanvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        if (axesCanvas.width !== Math.round(rect.width * dpr) ||
            axesCanvas.height !== Math.round(rect.height * dpr)) {
            axesCanvas.width = Math.round(rect.width * dpr);
            axesCanvas.height = Math.round(rect.height * dpr);
        }
        axesCanvas.style.top = rect.top + 'px';
        axesCanvas.style.left = rect.left + 'px';
        axesCanvas.style.width = rect.width + 'px';
        axesCanvas.style.height = rect.height + 'px';
        return true;
    }

    function drawAxes() {
        const game = getGame();
        if (!game || !axesCanvas) return;
        const ctx = axesCanvas.getContext('2d');
        if (!ctx) return;
        ctx.clearRect(0, 0, axesCanvas.width, axesCanvas.height);

        const scale = game.scale;
        const ox = game.offset[0] / 256 * scale;
        const oy = game.offset[1] / 256 * scale;
        const W = axesCanvas.width, H = axesCanvas.height;

        ctx.save();
        ctx.lineWidth = Math.max(2, window.devicePixelRatio || 1);
        ctx.setLineDash([10 * (window.devicePixelRatio || 1), 6 * (window.devicePixelRatio || 1)]);

        ctx.strokeStyle = '#e53935';
        ctx.beginPath();
        ctx.moveTo(ox, 0);
        ctx.lineTo(ox, H);
        ctx.stroke();

        ctx.strokeStyle = '#1e88e5';
        ctx.beginPath();
        ctx.moveTo(0, oy);
        ctx.lineTo(W, oy);
        ctx.stroke();
        ctx.setLineDash([]);

        // Подписи квадрантов (по знакам координат).
        const dpr = window.devicePixelRatio || 1;
        ctx.font = `${Math.round(13 * dpr)}px 'Nunito', sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const colors = { 1: '#2e7d32', 2: '#6a1b9a', 3: '#c62828', 4: '#ef6c00' };
        const labels = [
            { q: 1, x: ox + 70 * dpr, y: oy + 70 * dpr },
            { q: 2, x: ox - 70 * dpr, y: oy + 70 * dpr },
            { q: 3, x: ox - 70 * dpr, y: oy - 70 * dpr },
            { q: 4, x: ox + 70 * dpr, y: oy - 70 * dpr },
        ];
        for (const l of labels) {
            ctx.fillStyle = 'rgba(255,255,255,0.88)';
            ctx.fillRect(l.x - 24 * dpr, l.y - 13 * dpr, 48 * dpr, 26 * dpr);
            ctx.strokeStyle = colors[l.q];
            ctx.lineWidth = 2 * dpr;
            ctx.strokeRect(l.x - 24 * dpr, l.y - 13 * dpr, 48 * dpr, 26 * dpr);
            ctx.fillStyle = colors[l.q];
            ctx.fillText('Q' + l.q, l.x, l.y);
        }
        ctx.restore();
    }

    function axesLoop() {
        if (!axesEnabled) return;
        if (!getGame()) { stopAxes(); return; }
        if (!resizeAxesCanvas()) { stopAxes(); return; }
        drawAxes();
        axesRaf = requestAnimationFrame(axesLoop);
    }

    function startAxes() {
        if (axesEnabled) return;
        ensureAxesStyles();
        axesEnabled = true;
        if (!axesCanvas) {
            axesCanvas = document.createElement('canvas');
            axesCanvas.className = 'ui-quad-axes-canvas';
            document.body.appendChild(axesCanvas);
        }
        axesLoop();
    }

    function stopAxes() {
        axesEnabled = false;
        if (axesRaf) { cancelAnimationFrame(axesRaf); axesRaf = null; }
        if (axesCanvas) { axesCanvas.remove(); axesCanvas = null; }
    }

    function toggleAxes() {
        if (axesEnabled) stopAxes(); else startAxes();
        return axesEnabled;
    }

    // ============================================================
    // Создание набора из текущей карты
    // ============================================================
    async function ensureMapSlots(needed, mode) {
        if (mode !== 'online') return true;
        let count = 0;
        try {
            const entries = await getEntries('online');
            count = Array.isArray(entries) ? entries.length : 0;
        } catch (e) {
            console.warn('[quadrants] map count check failed:', e);
            return true;
        }
        if (count + needed > ONLINE_MAP_LIMIT) {
            alert(t(
                `На сервере ограничено количество карт: ${ONLINE_MAP_LIMIT}.\n` +
                `Сейчас у вас карт: ${count}. Для операции нужно ещё: ${needed}.\n` +
                'Удалите ненужные карты и попробуйте снова.',
                `The server limits the number of maps: ${ONLINE_MAP_LIMIT}.\n` +
                `You currently have: ${count}. This operation needs: ${needed} more.\n` +
                'Delete some maps and try again.'
            ));
            return false;
        }
        return true;
    }

    async function createGuestMap(name, data) {
        const keys = await window.game.ArrowsDB.getAllKeys('mapCache');
        const used = new Set();
        for (const k of (keys || [])) {
            if (typeof k !== 'string' || !k.startsWith('local-')) continue;
            if (k.startsWith('local-online-')) continue;
            const rest = k.slice(6);
            const n = parseInt(rest, 10);
            if (!isNaN(n) && String(n) === rest) used.add(n);
        }
        let n = 1;
        while (used.has(n)) n++;
        const rec = {
            id: 'local-' + n,
            name,
            data,
            version: 1,
            isPublic: false,
            tags: [],
        };
        await originalArrowsWrite('mapCache', rec);
        return rec;
    }

    async function createOnlineMap(name, data) {
        const newMap = await new Promise((resolve, reject) => {
            try { window.game.Routes.createMap(resolve); }
            catch (e) { reject(e); }
        });
        if (!newMap || !newMap.id) throw new Error('createMap failed');
        newMap.name = name;
        newMap.tags = [];
        newMap.isPublic = false;
        const status = await window.game.Routes.saveMap(newMap.id, data);
        if (status !== 200) throw new Error('saveMap status ' + status);
        await new Promise(resolve => {
            try {
                window.game.Routes.saveMapInfo(newMap, () => resolve());
            } catch (e) { resolve(); }
        });
        if (typeof newMap.version !== 'number') newMap.version = 1;
        newMap.data = data;
        return newMap;
    }

    async function createMapWithData(mode, name, data) {
        if (mode === 'guest') return createGuestMap(name, data);
        return createOnlineMap(name, data);
    }

    async function deleteMap(mode, id) {
        try {
            if (mode === 'guest') {
                await window.game.ArrowsDB.remove('mapCache', id);
            } else {
                await new Promise(resolve => {
                    try { window.game.Routes.deleteMap(id, () => resolve()); }
                    catch (e) { resolve(); }
                });
            }
        } catch (e) {}
    }

    function splitDataIntoParts(data) {
        const game = getGame();
        if (!game) return null;
        const Ctor = game.gameMap.constructor;
        const tmp = new Ctor();
        loadIntoMap(tmp, data);
        return splitGameMap({ gameMap: tmp });
    }

    // Группирует четыре части набора в одну запись для панели быстрого перехода.
    function groupMaps(maps, mode) {
        if (!Array.isArray(maps)) return maps;
        const groups = new Map();
        const plain = [];
        for (const m of maps) {
            const p = m ? parseQuadName(m.name) : null;
            if (!p) { plain.push(m); continue; }
            if (!groups.has(p.base)) groups.set(p.base, {});
            groups.get(p.base)[p.q] = m;
        }

        const out = plain.slice();
        for (const [base, byQ] of groups) {
            let complete = true;
            for (let q = 1; q <= 4; q++) {
                if (!byQ[q] || typeof byQ[q].data !== 'string') { complete = false; break; }
            }
            if (!complete) {
                for (let q = 1; q <= 4; q++) if (byQ[q]) out.push(byQ[q]);
                continue;
            }

            const combined = assembleSetData(byQ);
            if (combined === null) {
                for (let q = 1; q <= 4; q++) if (byQ[q]) out.push(byQ[q]);
                continue;
            }

            const set = makeSet(base, byQ, mode || activeSet?.mode || 'online', 1);
            let currentQ = 1;
            let id = byQ[1].id;
            if (activeSet && activeSet.base === base) {
                currentQ = activeSet.currentQ;
                id = activeSet.currentId || id;
            }
            set.currentQ = currentQ;
            set.currentId = id;

            let versionSum = 0;
            for (let q = 1; q <= 4; q++) versionSum += (byQ[q].version || 1);

            out.push({
                id,
                name: base,
                data: combined,
                version: versionSum,
                isPublic: false,
                tags: [],
                __laQuadSet: set,
            });
        }
        return out;
    }

    async function promptBaseName(initial, mode, reuseCurrent) {
        let value = String(initial || 'map').replace(/^_Q[1-4]_/, '').trim();
        if (value.length > MAX_BASE_LEN) value = value.slice(0, MAX_BASE_LEN);

        while (true) {
            const raw = prompt(t(
                reuseCurrent
                    ? `Имя набора карт. Текущая карта станет _Q1_<имя>, будут созданы _Q2_… и ещё две части.\nМаксимум ${MAX_BASE_LEN} символов:`
                    : `Имя набора карт (будут созданы _Q1_…, _Q2_…, _Q3_…, _Q4_…).\nМаксимум ${MAX_BASE_LEN} символов:`,
                reuseCurrent
                    ? `Map set name. The current map will become _Q1_<name>, _Q2_… and two more parts will be created.\nMaximum ${MAX_BASE_LEN} characters:`
                    : `Map set name (_Q1_…, _Q2_…, _Q3_…, _Q4_… will be created).\nMaximum ${MAX_BASE_LEN} characters:`
            ), value);
            if (raw === null) return null;
            value = raw.trim();
            if (!value) continue;
            if (value.length > MAX_BASE_LEN) {
                alert(t(
                    `Слишком длинное имя: максимум ${MAX_BASE_LEN} символов.`,
                    `Name is too long: maximum ${MAX_BASE_LEN} characters.`
                ));
                value = value.slice(0, MAX_BASE_LEN);
                continue;
            }
            const entries = await getEntries(mode);
            const collision = entries.some(e => {
                const p = parseQuadName(e && e.name);
                return p && p.base === value;
            });
            if (collision) {
                alert(t(
                    `Набор с именем «${value}» уже существует. Выберите другое имя.`,
                    `A set named "${value}" already exists. Choose another name.`
                ));
                continue;
            }
            return value;
        }
    }

    async function duplicateQuadSet(entry) {
        if (!entry) return false;
        let set = entry.__laQuadSet || null;
        if (!set || !set.complete) return false;

        const mode = set.mode || (entry.id && entry.id.startsWith('local-') ? 'guest' : 'online');
        let combined = entry.data;
        let sourceSet = set;
        if (activeSet && activeSet.base === set.base) {
            sourceSet = activeSet;
            combined = combinedBase64(getGame());
        }
        if (typeof combined !== 'string') combined = assembleSetData(sourceSet.byQ);
        if (typeof combined !== 'string') {
            alert(t('Не удалось собрать карту для копирования.', 'Failed to assemble map for copying.'));
            return true;
        }

        const base = await promptBaseName(set.base + ' 1', mode);
        if (!base) return true;

        const parts = splitDataIntoParts(combined);
        if (!parts) {
            alert(t('Не удалось разбить карту для копирования.', 'Failed to split map for copying.'));
            return true;
        }
        if (isPartOversized(parts)) {
            alert(t(
                'Одна из частей копии больше 2 000 000 символов. Сначала уменьшите или сдвиньте карту.',
                'A copied part is larger than 2,000,000 chars. Shrink or shift the map first.'
            ));
            return true;
        }
        if (!(await ensureMapSlots(4, mode))) return true;

        const created = {};
        try {
            for (let q = 1; q <= 4; q++) {
                created[q] = await createMapWithData(mode, makeQuadName(base, q), parts[q].data);
            }
        } catch (e) {
            for (let q = 1; q <= 4; q++) {
                if (created[q] && created[q].id) await deleteMap(mode, created[q].id);
            }
            alert(t('Не удалось создать копию набора: ', 'Failed to create set copy: ') + e.message);
            return true;
        }
        alert(t(
            `Создана копия набора: _Q1_${base} … _Q4_${base}.`,
            `Set copy created: _Q1_${base} … _Q4_${base}.`
        ));
        return true;
    }

    async function splitCurrentMap() {
        if (splitBusy) return;
        splitBusy = true;
        try {
            const nav = getNav();
            const gp = nav?.gamePage;
            const game = gp?.game;
            if (!game || !gp.mapInfo) {
                alert(t('Откройте карту и попробуйте снова.', 'Open a map and try again.'));
                return;
            }
            if (activeSet) {
                alert(t('Карта уже в режиме квадрантов.', 'This map is already a quadrant set.'));
                return;
            }

            const mode = gp.mapInfo.id && gp.mapInfo.id.startsWith('local-')
                ? 'guest' : await detectMode(true);
            const base = await promptBaseName(gp.mapInfo.name || 'map', mode, true);
            if (!base) return;

            let parts = splitGameMap(game);
            if (isPartOversized(parts)) {
                const placed = await offerAutoPlaceForOverflow();
                if (placed) {
                    parts = splitGameMap(game);
                }
                if (isPartOversized(parts)) {
                    alert(t(
                        'Одна из частей всё ещё больше 2 000 000 символов. Уменьшите карту, ' +
                        'сдвиньте её вручную или разбейте на большее число частей.',
                        'A part is still larger than 2,000,000 chars. Shrink or move the map manually ' +
                        'or split it into more parts.'
                    ));
                    return;
                }
            }

            if (!(await ensureMapSlots(3, mode))) return;

            const created = {};
            try {
                // Текущая карта станет Q1; создаём только Q2–Q4.
                for (let q = 2; q <= 4; q++) {
                    created[q] = await createMapWithData(mode, makeQuadName(base, q), parts[q].data);
                }

                const oldInfo = gp.mapInfo;
                const tags = Array.isArray(oldInfo.tags) ? oldInfo.tags : [];
                const newVersion = (oldInfo.version || 0) + 1;

                const byQ = { 1: oldInfo };
                for (let q = 2; q <= 4; q++) byQ[q] = created[q];
                const set = makeSet(base, byQ, mode, 1);

                // Сохраняем текущую карту как Q1 с префиксом.
                if (mode === 'online') {
                    const st = await originalRoutesSaveMap(oldInfo.id, parts[1].data);
                    if (st !== 200) throw new Error('saveMap status ' + st);
                    await new Promise(resolve => {
                        try {
                            originalRoutesSaveMapInfo({
                                id: oldInfo.id,
                                name: makeQuadName(base, 1),
                                isPublic: false,
                                tags,
                            }, () => resolve());
                        } catch (e) { resolve(); }
                    });
                    await originalArrowsWrite('mapCache', {
                        id: oldInfo.id,
                        name: makeQuadName(base, 1),
                        data: parts[1].data,
                        version: newVersion,
                        isPublic: false,
                        tags,
                    });
                } else {
                    await originalArrowsWrite('mapCache', {
                        id: oldInfo.id,
                        name: makeQuadName(base, 1),
                        data: parts[1].data,
                        version: newVersion,
                        isPublic: false,
                        tags,
                    });
                }

                const combined = combinedBase64(game);
                Object.assign(oldInfo, {
                    name: base,
                    data: combined,
                    version: newVersion,
                    isPublic: false,
                    tags,
                });
                set.byQ[1] = oldInfo;
                set.ids[1] = oldInfo.id;
                set.byId[oldInfo.id] = 1;
                set.partData[1] = parts[1].data;
                set.currentQ = 1;
                set.currentId = oldInfo.id;
                activeSet = set;

                updateDocumentTitle(base);
                startAxes();

                alert(t(
                    `Текущая карта стала _Q1_${base}; созданы _Q2_${base}, _Q3_${base}, _Q4_${base}.`,
                    `The current map became _Q1_${base}; _Q2_${base}, _Q3_${base}, _Q4_${base} were created.`
                ));
            } catch (e) {
                for (let q = 2; q <= 4; q++) {
                    if (created[q] && created[q].id) await deleteMap(mode, created[q].id);
                }
                alert(t('Не удалось разбить карту: ', 'Failed to split map: ') + e.message);
                return;
            }
        } catch (e) {
            console.error('[quadrants] split failed:', e);
            alert(t('Ошибка разбиения: ', 'Split failed: ') + e.message);
        } finally {
            splitBusy = false;
        }
    }

    // ============================================================
    // Установка хуков и API
    // ============================================================
    function installHooks() {
        if (installed) return true;
        const g = window.game;
        if (!g || !g.navigation || !g.Routes || !g.ArrowsDB) return false;

        originalGoToGame = g.navigation.goToGame.bind(g.navigation);
        originalRoutesSaveMap = g.Routes.saveMap.bind(g.Routes);
        originalRoutesSaveMapInfo = g.Routes.saveMapInfo.bind(g.Routes);
        originalArrowsWrite = g.ArrowsDB.write.bind(g.ArrowsDB);

        g.navigation.goToGame = hookedGoToGame;
        g.Routes.saveMap = hookedRoutesSaveMap;
        g.Routes.saveMapInfo = hookedRoutesSaveMapInfo;
        g.ArrowsDB.write = hookedArrowsWrite;

        installed = true;
        return true;
    }

    // Заглушка: сохраняем имя/публичность для всех четырёх частей.
    async function hookedRoutesSaveMapInfo(e, cb) {
        const found = e && e.id ? activeSetForId(e.id) : null;
        if (!found || activeSet.mode !== 'online') {
            return originalRoutesSaveMapInfo(e, cb);
        }
        const { set, q } = found;
        let newBase = e.name;
        const p = parseQuadName(newBase);
        if (p) newBase = p.base;
        if (typeof newBase !== 'string' || !newBase.trim()) newBase = set.base;
        newBase = newBase.trim().slice(0, MAX_BASE_LEN);

        if (e.isPublic) {
            alertPublicBlocked(set);
            e.isPublic = false;
        }
        set.base = newBase;
        set.displayName = newBase;
        e.name = newBase;
        updateDocumentTitle(set.base);

        const calls = [];
        for (let qq = 1; qq <= 4; qq++) {
            const info = set.byQ[qq];
            if (!info) continue;
            const payload = {
                id: info.id,
                name: markerName(set, qq),
                isPublic: false,
                tags: Array.isArray(e.tags) ? e.tags : (info.tags || []),
            };
            info.name = qq === set.currentQ ? set.base : markerName(set, qq);
            info.isPublic = false;
            if (Array.isArray(payload.tags)) info.tags = payload.tags;
            calls.push(new Promise(resolve => {
                try { originalRoutesSaveMapInfo(payload, () => resolve()); }
                catch (err) { resolve(); }
            }));
        }
        await Promise.all(calls);
        if (typeof cb === 'function') cb(200);
        revertPublicUI();
    }

    function startInstallLoop() {
        let tries = 0;
        const timer = setInterval(() => {
            tries++;
            if (installHooks()) {
                clearInterval(timer);
                startReconcileWatcher();
                startStaleCleanupWatcher();
            } else if (tries > 200) {
                clearInterval(timer);
            }
        }, 250);
        if (installHooks()) {
            clearInterval(timer);
            startReconcileWatcher();
            startStaleCleanupWatcher();
        }
    }

    window.__laQuadrants = {
        parseQuadName,
        isQuadName,
        makeQuadName,
        quadrantOfChunk,
        getActiveSet: () => activeSet,
        detectMode,
        groupMaps,
        ensureMapSlots,
        splitDataIntoParts,
        duplicateQuadSet,
        splitCurrentMap,
        autoPlaceCurrentMap,
        toggleAxes,
        startAxes,
        stopAxes,
        findBestShift,
        splitGameMap,
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startInstallLoop);
    } else {
        startInstallLoop();
    }

    console.log('[quadrants.js] loaded');
})();
