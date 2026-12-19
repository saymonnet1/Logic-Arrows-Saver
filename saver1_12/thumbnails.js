// thumbnails.js — кнопки «Скопировать ссылку» и «Дублировать» на странице /maps

(function() {
    'use strict';

    function getLanguage() {
        const storedLang = localStorage.getItem('lang');
        if (storedLang) return storedLang.startsWith('ru') ? 'ru' : 'en';
        const htmlLang = document.documentElement.lang;
        if (htmlLang && htmlLang.startsWith('ru')) return 'ru';
        const navLang = navigator.language || 'en';
        return navLang.startsWith('ru') ? 'ru' : 'en';
    }
    function t(ru, en) { return getLanguage() === 'ru' ? ru : 'en'; }

    const COPY_ICON_SVG =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ' +
        'fill="none" stroke="currentColor" stroke-width="2.2" ' +
        'stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>' +
        '<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>' +
        '</svg>';

    const CHECK_ICON_SVG =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ' +
        'fill="none" stroke="currentColor" stroke-width="2.5" ' +
        'stroke-linecap="round" stroke-linejoin="round">' +
        '<polyline points="20 6 9 17 4 12"/>' +
        '</svg>';

    const DUPLICATE_ICON_SVG =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ' +
        'fill="none" stroke="currentColor" stroke-width="2.2" ' +
        'stroke-linecap="round" stroke-linejoin="round">' +
        '<rect x="9" y="9" width="12" height="12" rx="2"/>' +
        '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
        '</svg>';

    async function loadMapDataByName() {
        const map = new Map();
        try {
            const ArrowsDB = window.game?.ArrowsDB;
            if (!ArrowsDB) return map;
            const keys = await ArrowsDB.getAllKeys('mapCache');
            for (const key of keys) {
                try {
                    const r = await ArrowsDB.read('mapCache', key);
                    if (r && r.name && r.id) {
                        if (!map.has(r.name)) map.set(r.name, []);
                        map.get(r.name).push(r);
                    }
                } catch (e) {}
            }
        } catch (e) {}
        return map;
    }

    async function copyToClipboard(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            try { await navigator.clipboard.writeText(text); return true; } catch (e) {}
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

    function showCopyFeedback(btn, ok) {
        if (ok) {
            const orig = btn.innerHTML;
            btn.innerHTML = CHECK_ICON_SVG;
            btn.classList.add('ui-saved-item-copy-success');
            setTimeout(() => {
                btn.innerHTML = orig;
                btn.classList.remove('ui-saved-item-copy-success');
            }, 1200);
        } else {
            btn.classList.add('ui-saved-item-copy-error');
            setTimeout(() => btn.classList.remove('ui-saved-item-copy-error'), 1200);
        }
    }

    function addActionButtons(cardEl, mapId) {
        if (cardEl.querySelector('.ui-saved-item-copy')) return;

        const copyBtn = document.createElement('div');
        copyBtn.className = 'ui-saved-item-copy';
        copyBtn.title = t('Скопировать ссылку', 'Copy link');
        copyBtn.innerHTML = COPY_ICON_SVG;
        copyBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            e.preventDefault();
            const url = `${window.location.protocol}//${window.location.host}/map-${mapId}`;
            const ok = await copyToClipboard(url);
            if (ok) showCopyFeedback(copyBtn, true);
            else prompt(t('Скопируйте ссылку:', 'Copy link:'), url);
        });
        copyBtn.addEventListener('pointerdown', e => e.stopPropagation());
        copyBtn.addEventListener('mousedown', e => e.stopPropagation());
        cardEl.appendChild(copyBtn);

        const dupBtn = document.createElement('div');
        dupBtn.className = 'ui-saved-item-duplicate';
        dupBtn.title = t('Дублировать карту', 'Duplicate map');
        dupBtn.innerHTML = DUPLICATE_ICON_SVG;
        dupBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (typeof window.__laDuplicateMap === 'function') {
                window.__laDuplicateMap(mapId);
            }
        });
        dupBtn.addEventListener('pointerdown', e => e.stopPropagation());
        dupBtn.addEventListener('mousedown', e => e.stopPropagation());
        cardEl.appendChild(dupBtn);
    }

    async function processCard(cardEl, mapByName, usedIds) {
        if (cardEl.dataset.thumbProcessed === '1') return;

        const nameEl = cardEl.querySelector('.ui-saved-item-name');
        if (!nameEl) return;
        const name = nameEl.innerText.trim();
        const entries = mapByName.get(name);
        if (!entries || entries.length === 0) return;

        let entry = null;
        for (const e of entries) {
            if (usedIds.has(e.id)) continue;
            entry = e;
            break;
        }
        if (!entry) entry = entries[0];

        usedIds.add(entry.id);
        cardEl.dataset.thumbProcessed = '1';
        cardEl.dataset.thumbMapId = entry.id;

        addActionButtons(cardEl, entry.id);
    }

    async function processAllCards() {
        const mapsPage = document.querySelector('.maps-page');
        if (!mapsPage) return;
        const cards = mapsPage.querySelectorAll('.ui-saved-item');
        if (cards.length === 0) return;

        const mapByName = await loadMapDataByName();
        const usedIds = new Set();
        for (const card of cards) {
            if (card.dataset.thumbProcessed === '1' && card.dataset.thumbMapId) {
                usedIds.add(card.dataset.thumbMapId);
            }
        }
        for (const card of cards) {
            await processCard(card, mapByName, usedIds);
        }
    }

    function ensureStyles() {
        if (document.querySelector('#thumb-styles')) return;
        const style = document.createElement('style');
        style.id = 'thumb-styles';
        style.textContent = `
            .ui-saved-item-copy,
            .ui-saved-item-duplicate {
                position: absolute;
                right: 0.7em;
                width: 1.5em;
                height: 1.5em;
                color: #666;
                cursor: pointer;
                z-index: 2;
                transition: color 0.15s, transform 0.15s;
            }
            .ui-saved-item-copy { top: 2.6em; }
            .ui-saved-item-duplicate { top: 4.4em; }
            .ui-saved-item-copy:hover,
            .ui-saved-item-duplicate:hover {
                color: #3556a3;
                transform: scale(1.12);
            }
            .ui-saved-item-copy.ui-saved-item-copy-success { color: #2a9d2a; }
            .ui-saved-item-copy.ui-saved-item-copy-error { color: #c62828; }

            @media (orientation: portrait) {
                .ui-saved-item-copy,
                .ui-saved-item-duplicate {
                    top: 2.0em;
                    right: 0.5em;
                }
                .ui-saved-item-duplicate { top: 3.6em; }
            }
        `;
        document.head.appendChild(style);
    }

    function observeMapsPage() {
        const observer = new MutationObserver(() => {
            if (document.querySelector('.maps-page')) {
                ensureStyles();
                setTimeout(processAllCards, 100);
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    function startRetryLoop() {
        setInterval(() => {
            const pending = document.querySelector('.ui-saved-item:not([data-thumb-processed="1"])');
            if (pending && document.querySelector('.maps-page')) processAllCards();
        }, 3000);
    }

    function init() {
        ensureStyles();
        observeMapsPage();
        startRetryLoop();
        setTimeout(processAllCards, 1500);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    console.log('[thumbnails.js] loaded');
})();