// ==UserScript==
// @name         Boothスキリストマネージャー (ユーザースクリプト版β)
// @namespace    https://github.com/NE7221/Booth-Like-Manager
// @version      1.1.2
// @description  BOOTHの「スキ！」/「スキ！リスト」を一覧表示・検索・並び替え・一括操作し、BOOTHサーバーと双方向同期できるユーザースクリプト版スキリストマネージャー。BOOTHのページ上で「スキマネを開く」ボタンから起動します。
// @author       NE
// @match        https://accounts.booth.pm/*
// @match        https://booth.pm/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @connect      booth.pm
// @connect      accounts.booth.pm
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/NE7221/Booth-Like-Manager/refs/heads/main/ski-manager.user.js
// @updateURL    https://raw.githubusercontent.com/NE7221/Booth-Like-Manager/refs/heads/main/ski-manager.user.js
// ==/UserScript==
(function () {
'use strict';

// ============================================================================
// Userscript adapter layer (userscript build only - not part of the extension)
// Provides __skiChrome (drop-in replacement for the extension APIs used by
// manager.js), GM_xmlhttpRequest helpers, cross-origin routing and the
// "busy" banner that replaces the extension's work tab.
// ============================================================================
const __SKI_VERSION = '1.1.2';
const __SKI_OVERLAY_ID = 'ski-manager-overlay';
const __SKI_LS_PREFIX = 'ski_manager_userscript:';
const __SKI_ACCOUNTS_ORIGIN = 'https://accounts.booth.pm';
const __SKI_MAIN_ORIGIN = 'https://booth.pm';

const __skiHasGMStorage = (typeof GM_setValue === 'function' && typeof GM_getValue === 'function');
const __skiHasGMXHR = (typeof GM_xmlhttpRequest === 'function') ||
    (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function');
const __SKI_GM_XHR_MISSING_MSG = 'この環境では GM_xmlhttpRequest が利用できないため、別オリジンへの通信（booth.pm / accounts.booth.pm 間の処理）を実行できません。Tampermonkey / Violentmonkey など GM_xmlhttpRequest 対応のユーザースクリプトマネージャーで実行してください。';

// ---------------------------------------------------------------------------
// Storage backend: GM_setValue/GM_getValue, with localStorage fallback.
// Values are stored as JSON strings so behaviour is identical across
// Tampermonkey / Violentmonkey / iOS Userscripts.
// ---------------------------------------------------------------------------
function __skiStorageSet(key, value) {
    if (__skiHasGMStorage) { GM_setValue(key, JSON.stringify(value)); return; }
    try { localStorage.setItem(__SKI_LS_PREFIX + key, JSON.stringify(value)); } catch (e) { console.error('ski-manager: storage set failed', e); }
}
function __skiStorageGet(key) {
    let raw = null;
    if (__skiHasGMStorage) { raw = GM_getValue(key, null); }
    else { try { raw = localStorage.getItem(__SKI_LS_PREFIX + key); } catch (e) { raw = null; } }
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw !== 'string') return raw; // defensive: a manager that stored a raw object
    try { return JSON.parse(raw); } catch (e) { return undefined; }
}
function __skiStorageDelete(key) {
    if (typeof GM_deleteValue === 'function') { GM_deleteValue(key); return; }
    try { localStorage.removeItem(__SKI_LS_PREFIX + key); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// GM_xmlhttpRequest promise wrapper + Response-like fetch used for the two
// manager-context cross-origin fetches (item metadata / public list import).
// ---------------------------------------------------------------------------
function __skiGMRequest(details) {
    return new Promise((resolve, reject) => {
        if (!__skiHasGMXHR) { reject(new Error(__SKI_GM_XHR_MISSING_MSG)); return; }
        const req = {
            method: details.method || 'GET',
            url: details.url,
            headers: details.headers || {},
            data: details.data,
            onload: (res) => resolve(res),
            onerror: (res) => reject(new Error('GM_xmlhttpRequest failed: ' + ((res && (res.statusText || res.error)) || 'network error'))),
            ontimeout: () => reject(new Error('GM_xmlhttpRequest timeout'))
        };
        if (typeof GM_xmlhttpRequest === 'function') { GM_xmlhttpRequest(req); }
        else { GM.xmlHttpRequest(req); }
    });
}

async function __skiXhrFetch(url, options) {
    const opts = options || {};
    let sameOrigin = false;
    try { sameOrigin = (new URL(url, location.href).origin === location.origin); } catch (e) { sameOrigin = false; }
    if (sameOrigin || !__skiHasGMXHR) {
        // Same-origin works with plain fetch. If GM is missing and the request
        // is cross-origin, fetch will fail - exactly what the caller expects
        // to handle - so let it try.
        return fetch(url, opts);
    }
    const res = await __skiGMRequest({
        method: opts.method || 'GET',
        url: url,
        headers: opts.headers || {},
        data: opts.body
    });
    const text = res.responseText || '';
    return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        text: async () => text,
        json: async () => JSON.parse(text)
    };
}

// ---------------------------------------------------------------------------
// Busy banner: replaces the extension's "do not close this tab" work-tab
// overlay. Shown while a routed operation is in flight.
// ---------------------------------------------------------------------------
function __skiBusyShow() {
    const el = document.getElementById('ski-manager-busy');
    if (el) el.style.display = 'flex';
}
function __skiBusyHide() {
    const el = document.getElementById('ski-manager-busy');
    if (el) el.style.display = 'none';
}

// Scoped querySelectorAll used by the rewritten merge-mode radio lookups.
function __skiQSA(selector) {
    const root = document.getElementById(__SKI_OVERLAY_ID);
    return (root || document).querySelectorAll(selector);
}

// ---------------------------------------------------------------------------
// GM (cross-origin) implementations of the page-context API functions.
// Used only when the function must run on the *other* BOOTH origin than the
// page the user currently has open.
// ---------------------------------------------------------------------------
async function __skiGmListNames() {
    try {
        const res = await __skiGMRequest({ url: __SKI_ACCOUNTS_ORIGIN + '/wish_list_names.json', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        return JSON.parse(res.responseText);
    } catch (e) { return { error: true, msg: e.toString() }; }
}
async function __skiGmListItems(listCode, page, isUncategorized) {
    try {
        let url = __SKI_ACCOUNTS_ORIGIN + '/wish_list_name_items.json?page=' + page;
        if (isUncategorized) url += '&uncategorized=true'; else if (listCode) url += '&wish_list_name_code=' + listCode;
        const res = await __skiGMRequest({ url: url, headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        return JSON.parse(res.responseText);
    } catch (e) { return { error: true, msg: e.toString() }; }
}
async function __skiGmCsrfToken(origin) {
    const topUrl = (origin === __SKI_ACCOUNTS_ORIGIN) ? (origin + '/wish_lists') : (origin + '/');
    const res = await __skiGMRequest({ url: topUrl });
    const doc = new DOMParser().parseFromString(res.responseText || '', 'text/html');
    const meta = doc.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : null;
}
async function __skiGmAddItemToList(listId, itemId, csrfToken) {
    const res = await __skiGMRequest({
        method: 'POST',
        url: __SKI_ACCOUNTS_ORIGIN + '/wish_list_names/' + listId + '/items.json',
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
        data: JSON.stringify({ item_ids: [parseInt(itemId, 10)] })
    });
    return res.status >= 200 && res.status < 300;
}
async function __skiGmRemoveItemFromList(listId, itemId, csrfToken) {
    const res = await __skiGMRequest({
        method: 'DELETE',
        url: __SKI_ACCOUNTS_ORIGIN + '/wish_list_names/' + listId + '/items.json',
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
        data: JSON.stringify({ item_ids: [parseInt(itemId, 10)] })
    });
    return res.status >= 200 && res.status < 300;
}
async function __skiGmLikeItem(itemId, csrfToken) {
    await __skiGMRequest({
        method: 'POST',
        url: __SKI_MAIN_ORIGIN + '/items/' + itemId + '/wish_list',
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/x-www-form-urlencoded' },
        data: 'authenticity_token=' + encodeURIComponent(csrfToken || '')
    });
}
async function __skiGmUnlikeItem(itemId, csrfToken) {
    await __skiGMRequest({
        method: 'DELETE',
        url: __SKI_MAIN_ORIGIN + '/items/' + itemId + '/wish_list',
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken }
    });
}

// Routing table for the functions the extension used to inject into a work
// tab. `directOrigin` is the origin the function belongs to; when the
// current page is on that origin the original function runs as-is in this
// page's context, otherwise the GM implementation above is used.
function __skiRouteFor(func) {
    if (typeof ApiFetch !== 'undefined') {
        if (func === ApiFetch.listNames) return { directOrigin: __SKI_ACCOUNTS_ORIGIN, gm: (args) => __skiGmListNames.apply(null, args) };
        if (func === ApiFetch.listItems) return { directOrigin: __SKI_ACCOUNTS_ORIGIN, gm: (args) => __skiGmListItems.apply(null, args) };
        if (func === ApiFetch.getCsrfToken) return { directOrigin: null, gm: (args, targetOrigin) => __skiGmCsrfToken(targetOrigin) };
    }
    if (typeof ApiWrite !== 'undefined') {
        if (func === ApiWrite.addItemToList) return { directOrigin: __SKI_ACCOUNTS_ORIGIN, gm: (args) => __skiGmAddItemToList.apply(null, args) };
        if (func === ApiWrite.removeItemFromList) return { directOrigin: __SKI_ACCOUNTS_ORIGIN, gm: (args) => __skiGmRemoveItemFromList.apply(null, args) };
        if (func === ApiWrite.likeItem) return { directOrigin: __SKI_MAIN_ORIGIN, gm: (args) => __skiGmLikeItem.apply(null, args) };
        if (func === ApiWrite.unlikeItem) return { directOrigin: __SKI_MAIN_ORIGIN, gm: (args) => __skiGmUnlikeItem.apply(null, args) };
    }
    return null;
}

// ---------------------------------------------------------------------------
// Fake work-tab registry. tabs.create() records the URL the extension wanted
// to open; scripting.executeScript() uses it to decide the target origin.
// ---------------------------------------------------------------------------
let __skiTabSeq = 0;
const __skiTabs = new Map();

const __skiChrome = {
    runtime: {
        getManifest: () => ({ version: __SKI_VERSION, name: 'Boothスキリストマネージャー (Userscript β)' })
    },
    storage: {
        local: {
            get: (keys, callback) => {
                const result = {};
                const list = Array.isArray(keys) ? keys : [keys];
                list.forEach((k) => { const v = __skiStorageGet(k); if (v !== undefined) result[k] = v; });
                if (callback) callback(result);
                return Promise.resolve(result);
            },
            set: (obj, callback) => {
                Object.keys(obj).forEach((k) => __skiStorageSet(k, obj[k]));
                if (callback) callback();
                return Promise.resolve();
            },
            remove: (keys, callback) => {
                const list = Array.isArray(keys) ? keys : [keys];
                list.forEach((k) => __skiStorageDelete(k));
                if (callback) callback();
                return Promise.resolve();
            }
        }
    },
    tabs: {
        create: async (props) => {
            const id = ++__skiTabSeq;
            __skiTabs.set(id, props && props.url ? props.url : location.href);
            return { id: id };
        },
        remove: (tabId) => {
            const list = Array.isArray(tabId) ? tabId : [tabId];
            list.forEach((id) => __skiTabs.delete(id));
            __skiBusyHide();
            return Promise.resolve();
        }
    },
    scripting: {
        executeScript: async (injection) => {
            const func = injection.func;
            const args = injection.args || [];
            const tabId = injection.target && injection.target.tabId;
            const tabUrl = tabId ? __skiTabs.get(tabId) : null;
            let targetOrigin = location.origin;
            if (tabUrl) { try { targetOrigin = new URL(tabUrl).origin; } catch (e) { /* keep current origin */ } }

            const route = (typeof func === 'function') ? __skiRouteFor(func) : null;
            if (!route) {
                // Not an API function: this is TabUtils.markAsBusy injecting
                // the "do not close" overlay into the work tab. Replace it
                // with the in-overlay busy banner.
                __skiBusyShow();
                return [{ result: undefined }];
            }
            if (route.directOrigin === null) {
                // getCsrfToken: reads the *target* origin's page. Direct call
                // only works when the target is the page we are on.
                if (targetOrigin === location.origin) return [{ result: await func.apply(null, args) }];
                return [{ result: await route.gm(args, targetOrigin) }];
            }
            if (targetOrigin === location.origin && route.directOrigin === location.origin) {
                return [{ result: await func.apply(null, args) }];
            }
            if (!__skiHasGMXHR) throw new Error(__SKI_GM_XHR_MISSING_MSG);
            return [{ result: await route.gm(args, targetOrigin) }];
        }
    }
};


// ==== Embedded UI assets (generated from manager.html / manager.css) ====
const __SKI_CSS = "/* ==== manager.css (scoped to #ski-manager-overlay) ==== */\n#ski-manager-overlay *, #ski-manager-overlay *::before, #ski-manager-overlay *::after { box-sizing: border-box; }\n#ski-manager-overlay { margin: 0; padding: 0; font-family: \"Helvetica Neue\", Arial, sans-serif; height: 100vh; overflow: hidden; color: #333; background: #f4f7f9; }\n#ski-manager-overlay .container { display: flex; height: 100%; }\n#ski-manager-overlay .pane { padding: 15px; overflow-y: auto; background: #fff; border-right: 1px solid #ddd; }\n#ski-manager-overlay .left-pane { width: 240px; flex-shrink: 0; display: flex; flex-direction: column; background: #fff; }\n#ski-manager-overlay .center-pane { flex: 1; background: #f0f2f5; display: flex; flex-direction: column; padding: 0; position: relative; }\n#ski-manager-overlay .right-pane { width: 280px; flex-shrink: 0; border-left: 1px solid #ddd; border-right: none; background: #fff; display: flex; flex-direction: column; }\n#ski-manager-overlay h2 { margin-top: 0; font-size: 15px; font-weight: bold; padding-bottom: 10px; margin-bottom: 0; color: #444; border-bottom: none; }\n#ski-manager-overlay .sidebar-header-row { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #eee; padding-bottom: 10px; margin-bottom: 15px; }\n#ski-manager-overlay .icon-only-btn { background: none; border: none; padding: 0 5px; cursor: pointer; font-size: 16px; color: #888; line-height: 1; margin: 0; width: auto; }\n#ski-manager-overlay .icon-only-btn:hover { background: none; color: #007bff; opacity: 0.8; }\n#ski-manager-overlay #list-container { list-style: none; padding: 0; margin: 0; flex: 1; overflow-y: auto; }\n#ski-manager-overlay .list-item { padding: 10px 12px; cursor: pointer; border-radius: 6px; margin-bottom: 4px; font-size: 14px; color: #555; transition: background 0.1s; }\n#ski-manager-overlay .list-item:hover { background: #f5f5f5; }\n#ski-manager-overlay .list-item.active { background: #e6f7ff; color: #007bff; font-weight: bold; }\n#ski-manager-overlay .left-pane .bottom-action button { width: 100%; display: block; margin-top: 8px; }\n#ski-manager-overlay #sync-progress-area { display: none; margin-bottom: 10px; font-size: 11px; color: #0056b3; background: #e8f4ff; border: 1px solid #b8daff; padding: 8px; border-radius: 4px; line-height: 1.4; }\n#ski-manager-overlay .header-area { padding: 10px 20px; background: #fff; border-bottom: none; flex-shrink: 0; display: flex; align-items: center; justify-content: space-between; height: 50px; z-index: 10; }\n#ski-manager-overlay #current-list-title { margin: 0; font-size: 18px; font-weight: bold; display: flex; align-items: center; gap: 10px; white-space: nowrap; }\n#ski-manager-overlay .update-bar { background-color: #bbc8e6; color: #333; padding: 8px 15px; font-size: 13px; display: flex; align-items: center; box-shadow: 0 2px 5px rgba(0,0,0,0.1); z-index: 100; }\n#ski-manager-overlay .update-bar > span { margin-right: auto; font-weight: bold; }\n#ski-manager-overlay .update-actions { display: flex; align-items: center; gap: 10px; }\n#ski-manager-overlay .update-btn { background: #fff; color: #333; text-decoration: none; padding: 4px 12px; border-radius: 4px; font-weight: bold; font-size: 11px; box-shadow: 0 1px 2px rgba(0,0,0,0.1); white-space: nowrap; }\n#ski-manager-overlay .info-btn { background: #fff; color: #555; border: 1px solid #ccc; padding: 4px 12px; border-radius: 4px; font-size: 11px; box-shadow: 0 1px 2px rgba(0,0,0,0.1); cursor: pointer; white-space: nowrap; }\n#ski-manager-overlay .info-btn:hover { background: #f0f0f0; }\n#ski-manager-overlay .close-icon { background: none; border: none; color: #555; font-size: 18px; cursor: pointer; padding: 0 5px; line-height: 1; }\n#ski-manager-overlay #search-container { flex: 1; margin: 0 10px; max-width: 300px; position: relative; }\n#ski-manager-overlay #search-input { width: 100%; padding: 6px 12px; border: 1px solid #ccc; border-radius: 20px; font-size: 13px; outline: none; transition: all 0.2s; background: #f9f9f9; }\n#ski-manager-overlay #search-input:focus { border-color: #007bff; background: #fff; box-shadow: 0 0 0 2px rgba(0,123,255,0.1); }\n#ski-manager-overlay #search-input:disabled { background: #eee; color: #999; cursor: not-allowed; border-color: #ddd; }\n#ski-manager-overlay #sort-container { margin-right: 10px; }\n#ski-manager-overlay #sort-select { padding: 6px 10px; border: 1px solid #ccc; border-radius: 4px; font-size: 13px; background: #fff; cursor: pointer; }\n#ski-manager-overlay .view-switcher { display: flex; border: 1px solid #ccc; border-radius: 4px; overflow: hidden; }\n#ski-manager-overlay .view-btn { padding: 6px 12px; border: none; background: #fff; cursor: pointer; font-size: 13px; color: #666; white-space: nowrap; border-right: 1px solid #ccc; }\n#ski-manager-overlay .view-btn:last-child { border-right: none; }\n#ski-manager-overlay .view-btn:hover { background: #f9f9f9; }\n#ski-manager-overlay .view-btn.active { background: #333; color: #fff; }\n#ski-manager-overlay #items-grid { padding: 25px; padding-bottom: 100px; overflow-y: auto; flex: 1; width: 100%; }\n#ski-manager-overlay #items-grid.mode-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); grid-auto-rows: max-content; gap: 20px; row-gap: 15px; align-content: start; }\n#ski-manager-overlay #items-grid.mode-grid .item-card { position: relative; background: #fff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 5px rgba(0,0,0,0.1); cursor: pointer; width: 100%; aspect-ratio: 1 / 1; display: flex; flex-direction: column; content-visibility: auto; contain-intrinsic-size: 180px 180px; transform: translateZ(0); }\n#ski-manager-overlay #items-grid.mode-grid .item-card:hover { transform: translateY(-3px) translateZ(0); box-shadow: 0 6px 15px rgba(0,0,0,0.15); z-index: 5; }\n#ski-manager-overlay #items-grid.mode-grid .item-card.selected { outline: 3px solid #007bff; }\n#ski-manager-overlay #items-grid.mode-grid .item-img { width: 100%; height: 100%; object-fit: cover; display: block; }\n#ski-manager-overlay .card-badge { position: absolute; top: 8px; left: 8px; z-index: 10; background: rgba(0, 0, 0, 0.75); color: #fff; font-size: 10px; padding: 3px 8px; border-radius: 4px; max-width: 85%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; box-shadow: 0 1px 2px rgba(0,0,0,0.2); }\n#ski-manager-overlay .card-lists-overlay { position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0, 0, 0, 0.9); color: #fff; display: flex; flex-direction: column; justify-content: center; align-items: center; padding: 10px; gap: 6px; opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 20; }\n#ski-manager-overlay #items-grid.mode-grid .item-card:hover .card-lists-overlay { opacity: 1; }\n#ski-manager-overlay .overlay-list-tag { background: #444; padding: 3px 10px; border-radius: 12px; font-size: 11px; border: 1px solid #666; }\n#ski-manager-overlay #items-grid.mode-grid .item-info-overlay { position: absolute; bottom: 0; left: 0; right: 0; background: rgba(255, 255, 255, 0.96); padding: 8px 10px; border-top: 1px solid rgba(0,0,0,0.05); display: flex; flex-direction: column; gap: 2px; z-index: 15; }\n#ski-manager-overlay #items-grid.mode-grid .item-shop { font-size: 10px; color: #777; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 2px; }\n#ski-manager-overlay #items-grid.mode-grid .info-row-bottom { display: flex; align-items: center; gap: 8px; font-size: 12px; line-height: 1.3; }\n#ski-manager-overlay #items-grid.mode-grid .item-price { color: #d93025; font-weight: bold; white-space: nowrap; }\n#ski-manager-overlay #items-grid.mode-grid .item-title { font-weight: normal; color: #333; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; }\n#ski-manager-overlay #items-grid.mode-list { display: flex; flex-direction: column; gap: 10px; }\n#ski-manager-overlay #items-grid.mode-list .item-card { display: grid; grid-template-columns: 80px 1.2fr 0.8fr 1fr 100px; align-items: center; gap: 15px; width: 100%; padding: 12px 15px; border: 1px solid #ddd; border-radius: 6px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,0.05); aspect-ratio: auto; min-height: auto; content-visibility: auto; contain-intrinsic-size: 180px; }\n#ski-manager-overlay #items-grid.mode-list .item-card:hover { background: #fafafa; }\n#ski-manager-overlay #items-grid.mode-list .item-card.selected { background: #e6f7ff; border-color: #007bff; }\n#ski-manager-overlay #items-grid.mode-list .item-img { width: 80px; height: 80px; object-fit: cover; border-radius: 4px; background: #eee; border: 1px solid #eee; }\n#ski-manager-overlay #items-grid.mode-list .list-info-col { display: flex; flex-direction: column; gap: 4px; justify-content: center; }\n#ski-manager-overlay #items-grid.mode-list .item-title { font-size: 14px; font-weight: bold; color: #333; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }\n#ski-manager-overlay #items-grid.mode-list .item-price { font-size: 13px; color: #d93025; font-weight: bold; }\n#ski-manager-overlay #items-grid.mode-list .item-shop { font-size: 12px; color: #666; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n#ski-manager-overlay #items-grid.mode-list .list-tags-area { display: flex; flex-wrap: wrap; gap: 4px; justify-content: flex-end; align-content: center; }\n#ski-manager-overlay .list-tag { font-size: 10px; background: #eee; padding: 2px 8px; border-radius: 10px; color: #555; white-space: nowrap; }\n#ski-manager-overlay #items-grid.mode-list .id-btn { display: flex; align-items: center; justify-content: center; width: 100%; height: 36px; font-size: 12px; font-weight: bold; color: #555; border: 1px solid #ccc; border-radius: 4px; text-decoration: none; background: #fdfdfd; transition: all 0.2s; }\n#ski-manager-overlay #items-grid.mode-list .id-btn:hover { background: #555; color: #fff; border-color: #555; }\n#ski-manager-overlay button { cursor: pointer; padding: 8px 16px; border: 1px solid #ccc; background: #fff; border-radius: 4px; font-size: 13px; }\n#ski-manager-overlay button:hover { background: #f0f0f0; }\n#ski-manager-overlay .primary-btn { background: #007bff; color: white; border-color: #007bff; width: 100%; display: block; margin-bottom: 8px; }\n#ski-manager-overlay .primary-btn:hover { background: #0056b3; }\n#ski-manager-overlay .warning-btn { background: #faad14; color: white; border-color: #faad14; width: 100%; display: block; margin-bottom: 8px; }\n#ski-manager-overlay .warning-btn:hover { background: #d48806; }\n#ski-manager-overlay .danger-btn { background: #fff; color: #dc3545; border-color: #dc3545; width: 100%; }\n#ski-manager-overlay .danger-btn:hover { background: #dc3545; color: white; }\n#ski-manager-overlay .black-btn { background: #333; color: white; border-color: #333; width: 100%; display: block; margin-top: 8px; }\n#ski-manager-overlay .black-btn:hover { background: #555; border-color: #555; }\n#ski-manager-overlay .beta-btn { background: #722ed1; color: white; border-color: #722ed1; width: 100%; display: block; margin-top: 8px; }\n#ski-manager-overlay .beta-btn:hover { background: #531dab; }\n#ski-manager-overlay .booth-btn { background-color: #ff4500; color: white; text-decoration: none; padding: 8px 16px; border-radius: 4px; font-size: 13px; font-weight: bold; transition: opacity 0.2s; }\n#ski-manager-overlay .booth-btn:hover { opacity: 0.8; }\n#ski-manager-overlay .fanbox-btn { background-color: #ffd700; color: #333; text-decoration: none; padding: 8px 16px; border-radius: 4px; font-size: 13px; font-weight: bold; transition: opacity 0.2s; }\n#ski-manager-overlay .fanbox-btn:hover { opacity: 0.8; }\n#ski-manager-overlay .twitter-btn { background-color: #87cefa; color: #333; text-decoration: none; padding: 4px 12px; border-radius: 4px; font-size: 12px; font-weight: bold; transition: opacity 0.2s; }\n#ski-manager-overlay .twitter-btn:hover { opacity: 0.8; }\n#ski-manager-overlay .right-pane .action-group { flex: 1; }\n#ski-manager-overlay .right-pane .bottom-action { margin-top: auto; padding-top: 15px; border-top: 1px solid #eee; }\n#ski-manager-overlay .right-pane .bottom-action button { width: 100%; }\n#ski-manager-overlay .btn-group { display: flex; gap: 8px; margin-top: 8px; }\n#ski-manager-overlay .btn-group button { flex: 1; }\n#ski-manager-overlay select { width: 100%; padding: 6px; margin-bottom: 8px; border: 1px solid #ccc; border-radius: 4px; }\n#ski-manager-overlay .selection-area { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; padding-bottom: 5px; border-bottom: 1px dashed #eee; }\n#ski-manager-overlay .selection-area p { margin: 0; font-size: 14px; }\n#ski-manager-overlay .selection-btns { display: flex; gap: 5px; }\n#ski-manager-overlay .sm-btn { padding: 4px 10px; font-size: 11px; height: auto; margin: 0; }\n#ski-manager-overlay .modal-overlay { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.5); display: flex; justify-content: center; align-items: center; z-index: 1000; }\n#ski-manager-overlay .modal-content { background: white; padding: 24px; border-radius: 8px; width: 420px; box-shadow: 0 4px 20px rgba(0,0,0,0.2); }\n#ski-manager-overlay textarea { width: 100%; height: 120px; margin: 15px 0; padding: 8px; border: 1px solid #ccc; }\n#ski-manager-overlay .modal-actions { display: flex; justify-content: flex-end; gap: 10px; }\n#ski-manager-overlay .checkbox-list { background: #f9f9f9; border: 1px solid #ccc; border-radius: 4px; padding: 10px; max-height: 120px; overflow-y: auto; }\n#ski-manager-overlay .checkbox-list label { display: flex; align-items: center; font-size: 13px; color: #333; cursor: pointer; padding: 4px 0; }\n#ski-manager-overlay .checkbox-list input[type=\"checkbox\"] { margin-right: 8px; }\n#ski-manager-overlay .rule-item { display: flex; justify-content: space-between; align-items: center;\r\n    background: #fff; border: 1px solid #ddd; padding: 6px 10px; margin-bottom: 5px; border-radius: 4px; }\n#ski-manager-overlay .rule-item-text { flex: 1; margin-right: 10px; line-height: 1.4; word-break: break-word; }\n#ski-manager-overlay .delete-rule-btn { background: #ff4d4f; color: white; border: none; padding: 4px 8px;\r\n    border-radius: 4px; font-size: 11px; cursor: pointer; transition: background 0.2s; }\n#ski-manager-overlay .delete-rule-btn:hover { background: #cf1322; }\n\n/* ==== userscript additions ==== */\n/* Userscript-only additions (appended after the scoped manager.css) */\n#ski-manager-overlay { position: fixed; top: 0; left: 0; right: 0; bottom: 0; width: 100%; height: 100%; z-index: 2147483000; }\n#ski-manager-overlay .ski-manager-ui { height: 100%; }\n#ski-manager-busy { position: absolute; top: 0; left: 0; right: 0; z-index: 3000; background: rgba(200, 0, 0, 0.92); color: #fff; padding: 10px 16px; font-size: 14px; font-weight: bold; align-items: center; justify-content: center; text-align: center; }\n#ski-manager-close-btn { position: absolute; top: 8px; right: 8px; z-index: 2500; background: #333; color: #fff; border: none; border-radius: 16px; padding: 6px 14px; font-size: 13px; cursor: pointer; opacity: 0.9; }\n#ski-manager-close-btn:hover { opacity: 1; }\n@media (max-width: 860px) {\n  #ski-manager-overlay .container { flex-direction: column; overflow-y: auto; }\n  #ski-manager-overlay .left-pane { width: 100%; flex-shrink: 1; }\n  #ski-manager-overlay .right-pane { width: 100%; flex-shrink: 1; border-left: none; border-top: 1px solid #ddd; }\n  #ski-manager-overlay .center-pane { min-height: 70vh; flex: none; }\n  #ski-manager-overlay #list-container { display: flex; flex-wrap: wrap; gap: 4px; }\n  #ski-manager-overlay .header-area { flex-wrap: wrap; height: auto; gap: 8px; }\n}\n";
const __SKI_HTML = "<div class=\"container\">\n    <aside class=\"pane left-pane\">\n      <div class=\"sidebar-header-row\">\n        <h2>スキリスト一覧</h2>\n        <button id=\"about-app-btn\" class=\"icon-only-btn\" title=\"バージョン情報\">ⓘ</button>\n      </div>\n      \n      <ul id=\"list-container\"></ul>\n      <div class=\"bottom-action\">\n        <button id=\"refresh-lists-btn\">🔄 リスト一覧を更新</button>\n      </div>\n    </aside>\n\n    <main class=\"pane center-pane\">\n      \n      <div id=\"update-notification\" class=\"update-bar\" style=\"display: none;\">\n        <span>🎉 新しいバージョン (<span id=\"new-version-num\"></span>) が利用可能です</span>\n        <div class=\"update-actions\">\n            <a id=\"update-link\" href=\"#\" target=\"_blank\" class=\"update-btn\">ダウンロードページへ</a>\n            <button id=\"show-changelog-btn\" class=\"info-btn\">更新内容</button>\n            <button id=\"close-update-btn\" class=\"close-icon\">×</button>\n        </div>\n      </div>\n\n      <div class=\"header-area\">\n        <h2 id=\"current-list-title\">すべて</h2>\n        \n        <div id=\"search-container\">\n            <input type=\"text\" id=\"search-input\" placeholder=\"🔍 キーワード検索...\">\n        </div>\n\n        <div id=\"sort-container\">\n            <select id=\"sort-select\">\n                <option value=\"date_desc\">📅 登録が新しい順</option>\n                <option value=\"date_asc\">📅 登録が古い順</option>\n                <option value=\"id_desc\">✨ 新着順 (商品IDが大きい順)</option>\n                <option value=\"id_asc\">🕰️ 出品順 (商品IDが小さい順)</option>\n                <option value=\"price_desc\">💰 価格が高い順</option>\n                <option value=\"price_asc\">💰 価格が安い順</option>\n            </select>\n        </div>\n\n        <div class=\"view-switcher\">\n            <button id=\"btn-grid-view\" class=\"view-btn active\">⊞ カード</button>\n            <button id=\"btn-list-view\" class=\"view-btn\">≡ リスト</button>\n        </div>\n      </div>\n      <div id=\"items-grid\" class=\"items-grid mode-grid\"></div>\n    </main>\n\n    <aside class=\"pane right-pane\">\n      <div class=\"sidebar-header-row\">\n        <h2>操作</h2>\n        <button id=\"settings-btn\" class=\"icon-only-btn\" title=\"同期設定 (β)\" style=\"font-size: 18px;\">⚙️</button>\n      </div>\n\n      <div class=\"action-group\">\n        <div class=\"selection-area\">\n            <p><span id=\"selected-count\">0</span> 件選択中</p>\n            <div class=\"selection-btns\">\n                <button id=\"select-all-btn\" class=\"sm-btn\">全選択</button>\n                <button id=\"deselect-all-btn\" class=\"sm-btn\">解除</button>\n            </div>\n        </div>\n        \n        <div id=\"list-operation-area\">\n          <label>リスト操作</label>\n          <select id=\"target-list-select\"><option value=\"\">リストを選択...</option></select>\n          <div class=\"btn-group\">\n            <button id=\"add-to-list-btn\">リストに追加</button>\n            <button id=\"move-to-list-btn\" title=\"現在のリストから外して移動\">リストへ移動</button>\n          </div>\n        </div>\n\n        <hr>\n\n        <div id=\"item-delete-area\">\n          <button id=\"delete-items-btn\" class=\"danger-btn\">スキを外す</button>\n          <button id=\"remove-from-list-btn\" class=\"danger-btn\" style=\"display:none;\">このリストから外す</button>\n        </div>\n      </div>\n\n      <div class=\"bottom-action\">\n        <div id=\"sync-progress-area\"></div>\n        \n        <button id=\"sync-order-btn\" class=\"beta-btn\" style=\"display:none; margin-bottom: 8px;\">\n          🔃 順番のみ同期 (β)\n        </button>\n\n        <button id=\"sync-booth-btn\" class=\"primary-btn\">\n          🔄 Boothと同期 (読込)\n        </button>\n\n        <button id=\"push-to-booth-btn\" class=\"warning-btn\">\n          ☁ Boothに反映 (書込)\n        </button>\n\n        <button id=\"open-bulk-modal-btn\">＋ アイテム一括登録</button>\n\n        <button id=\"import-public-list-btn\" class=\"beta-btn\">\n          ⚡ 公開リスト取込 (β)\n        </button>\n\n        <button id=\"open-merge-modal-btn\" class=\"beta-btn\">\n          🔗 リスト連携 (β)\n        </button>\n\n        <button id=\"edit-list-btn\" class=\"black-btn\" style=\"display:none;\">このリストを編集</button>\n      </div>\n    </aside>\n  </div>\n\n  <div id=\"premium-modal\" class=\"modal-overlay\" style=\"display: none;\">\n    <div class=\"modal-content\" style=\"text-align: center; max-width: 400px; border: 2px solid #faad14;\">\n      <h3 style=\"color: #faad14; font-size: 20px; margin-top: 0;\">🔒 有料版限定機能</h3>\n      <p style=\"margin: 20px 0; line-height: 1.6; color: #555;\">\n        この機能を使用するには、<br>\n        <strong>有料版（Proプラン）</strong>へのアップグレードが必要です。\n      </p>\n      <div class=\"modal-actions\" style=\"justify-content: center; gap: 15px;\">\n        <button id=\"close-premium-btn\">閉じる</button>\n        <a href=\"https://q6neshop.booth.pm/items/7849548\" target=\"_blank\" class=\"primary-btn\" style=\"text-decoration: none; line-height: 32px; width: auto; padding: 0 20px; display: inline-block;\">\n          購入ページへ\n        </a>\n      </div>\n    </div>\n  </div>\n\n  <div id=\"settings-modal\" class=\"modal-overlay\" style=\"display: none;\">\n    <div class=\"modal-content\" style=\"max-width: 450px;\">\n      <h3 style=\"margin-top: 0;\">⚙️ 同期設定 (β版機能)</h3>\n      <div style=\"background: #f9f9f9; padding: 15px; border-radius: 6px; border: 1px solid #eee; margin: 15px 0;\">\n        <label style=\"display: block; margin-bottom: 15px; cursor: pointer;\">\n          <input type=\"checkbox\" id=\"setting-fast-sync\" style=\"margin-right: 8px;\">\n          <b style=\"font-size: 14px;\">新規登録のみ (高速化)</b>\n          <p style=\"margin: 5px 0 0 24px; font-size: 12px; color: #666; line-height: 1.4;\">\n            通常はリスト内アイテムを一通り同期し直しますが、過去に登録されたアイテムを検出した時点でそのリストの同期を終了します。\n          </p>\n        </label>\n        <label style=\"display: block; cursor: pointer;\">\n          <input type=\"checkbox\" id=\"setting-auto-sort\" style=\"margin-right: 8px;\">\n          <b style=\"font-size: 14px;\">順番を最後に同期する</b>\n          <p style=\"margin: 5px 0 0 24px; font-size: 12px; color: #666; line-height: 1.4;\">\n            「すべて」タブで読込同期したときのみ、最後に本家のスキリストから並び順を取得して同期します（通信量が少し増えます）。\n          </p>\n        </label>\n      </div>\n\n      <h4 style=\"margin: 20px 0 10px; font-size: 14px; border-bottom: 1px solid #ccc; padding-bottom: 5px;\">🔄 稼働中のリスト連携ルール</h4>\n      <div style=\"background: #f4f7f9; padding: 10px; border-radius: 6px; border: 1px solid #ddd; margin-bottom: 15px;\">\n          <ul id=\"auto-merge-rules-list\" style=\"list-style: none; padding: 0; margin: 0; max-height: 120px; overflow-y: auto; font-size: 12px; color: #555;\">\n          </ul>\n          <p id=\"no-rules-msg\" style=\"margin: 5px 0; font-size: 12px; color: #999; text-align: center;\">設定されている連携ルールはありません。</p>\n      </div>\n\n      <div style=\"margin-bottom: 15px;\">\n        <div style=\"display: flex; gap: 10px; margin-bottom: 8px;\">\n          <button id=\"export-rules-btn\" style=\"flex: 1;\">📤 ルールをエクスポート</button>\n          <button id=\"import-rules-btn\" style=\"flex: 1;\">📥 ルールをインポート</button>\n          <input type=\"file\" id=\"import-rules-file\" accept=\".json,application/json\" style=\"display: none;\">\n        </div>\n        <label style=\"display: block; cursor: pointer; font-size: 12px; color: #555;\">\n          <input type=\"checkbox\" id=\"import-replace-cb\" style=\"margin-right: 6px;\">\n          インポート時に既存のルールをすべて置き換える\n        </label>\n        <p style=\"margin: 6px 0 0; font-size: 11px; color: #999; line-height: 1.4;\">\n          リストの参照はIDで照合し、一致しない場合はリスト名で照合します。どちらの方法でも見つからないリストを含むルールは取り込まれません。\n        </p>\n      </div>\n\n      <div class=\"modal-actions\">\n        <button id=\"close-settings-btn\" class=\"primary-btn\" style=\"width: auto; padding: 6px 20px;\">保存して閉じる</button>\n      </div>\n    </div>\n  </div>\n\n  <div id=\"bulk-modal\" class=\"modal-overlay\" style=\"display: none;\">\n    <div class=\"modal-content\">\n      <h3>アイテム一括登録</h3>\n      <p>登録したいアイテムのURLを1行ずつ入力</p>\n      <textarea id=\"bulk-urls\" placeholder=\"https://booth.pm/ja/items/123456...\"></textarea>\n      <div class=\"modal-actions\">\n        <button id=\"cancel-bulk-btn\">キャンセル</button>\n        <button id=\"exec-bulk-btn\" class=\"primary-btn\">登録する</button>\n      </div>\n    </div>\n  </div>\n\n  <div id=\"public-import-modal\" class=\"modal-overlay\" style=\"display: none;\">\n    <div class=\"modal-content\">\n      <h3>公開リストから取り込み</h3>\n      <p style=\"font-size:12px; color:#666;\">他のユーザーが公開している「スキ！リスト」のURLを入力してください。</p>\n      <label style=\"font-size:12px; font-weight:bold; display:block; margin-top:10px;\">URL</label>\n      <input type=\"text\" id=\"public-list-url\" placeholder=\"https://booth.pm/wish_list_names/XXXX...\" style=\"width:100%; padding:8px; margin:5px 0 15px; border:1px solid #ccc; border-radius:4px;\">\n      <label style=\"font-size:12px; font-weight:bold; display:block;\">追加先リスト</label>\n      <select id=\"import-target-select\" style=\"width:100%; padding:8px; margin:5px 0 15px; border:1px solid #ccc; border-radius:4px;\">\n          <option value=\"\">未分類</option>\n      </select>\n      <div class=\"modal-actions\">\n        <button id=\"cancel-public-import-btn\">キャンセル</button>\n        <button id=\"exec-public-import-btn\" class=\"beta-btn\" style=\"color:white;\">取り込み開始</button>\n      </div>\n    </div>\n  </div>\n\n  <div id=\"merge-lists-modal\" class=\"modal-overlay\" style=\"display: none;\">\n    <div class=\"modal-content\" style=\"max-width: 450px;\">\n      <h3 style=\"margin-top: 0;\">🔗 リスト連携</h3>\n\n      <div style=\"background: #eef6ff; padding: 12px; border-radius: 6px; margin-bottom: 15px; border: 1px solid #bae7ff;\">\n        <label style=\"display: block; margin-bottom: 8px; cursor: pointer; font-size: 13px; font-weight: bold; color: #333;\">\n          <input type=\"radio\" name=\"merge-mode\" value=\"merge\" checked style=\"margin-right: 4px;\"> 統合モード (追加のみ)\n          <p style=\"font-size: 11px; color: #666; margin: 4px 0 0 20px; font-weight: normal; line-height: 1.4;\">連携元に追加された時だけ対象リストに追加します。元リストから消しても残ります。（バックアップ用）</p>\n        </label>\n        <label style=\"display: block; margin-bottom: 8px; cursor: pointer; font-size: 13px; font-weight: bold; color: #333;\">\n          <input type=\"radio\" name=\"merge-mode\" value=\"sync\" style=\"margin-right: 4px;\"> 同期モード (完全連動)\n          <p style=\"font-size: 11px; color: #666; margin: 4px 0 0 20px; font-weight: normal; line-height: 1.4;\">連携元の状態と完全に同期します。連携元のどれからもアイテムが消えた場合、対象リストからも自動で削除されます。</p>\n        </label>\n        <label style=\"display: block; cursor: pointer; font-size: 13px; font-weight: bold; color: #333;\">\n          <input type=\"radio\" name=\"merge-mode\" value=\"exclude\" style=\"margin-right: 4px;\"> 排他モード (自動除外)\n          <p style=\"font-size: 11px; color: #666; margin: 4px 0 0 20px; font-weight: normal; line-height: 1.4;\">トリガーリストにアイテムが入った場合、指定した複数の対象リストからそのアイテムを<strong style=\"color:#d93025;\">自動で削除</strong>します。（例:「購入済」に入れたら「検討中」から消す）</p>\n        </label>\n      </div>\n\n      <div id=\"ui-merge-sync\">\n        <label style=\"font-size:12px; font-weight:bold; display:block; margin-bottom:5px;\">連携元リスト（複数選択可）</label>\n        <div id=\"merge-source-lists\" class=\"checkbox-list\" style=\"margin-bottom: 15px;\"></div>\n\n        <label style=\"font-size:12px; font-weight:bold; display:block; margin-bottom:5px;\">対象リスト（単一）</label>\n        <select id=\"merge-target-select\" style=\"width:100%; padding:8px; margin-bottom: 15px; border:1px solid #ccc; border-radius:4px;\">\n            <option value=\"\">リストを選択...</option>\n        </select>\n\n        <label style=\"display: flex; align-items: center; cursor: pointer; margin-bottom: 10px; font-size: 13px; color: #d93025; font-weight: bold;\">\n          <input type=\"checkbox\" id=\"merge-remove-source-cb\" style=\"margin-right: 8px;\">\n          統合時に元のリストからアイテムを外す（移動扱いにする）\n        </label>\n      </div>\n\n      <div id=\"ui-exclude\" style=\"display: none;\">\n        <label style=\"font-size:12px; font-weight:bold; display:block; margin-bottom:5px;\">トリガーとなるリスト（単一）</label>\n        <select id=\"exclude-source-select\" style=\"width:100%; padding:8px; margin-bottom: 15px; border:1px solid #ccc; border-radius:4px;\">\n            <option value=\"\">リストを選択...</option>\n        </select>\n\n        <label style=\"font-size:12px; font-weight:bold; display:block; margin-bottom:5px;\">除外する対象リスト（複数選択可）</label>\n        <div id=\"exclude-target-lists\" class=\"checkbox-list\" style=\"margin-bottom: 15px;\"></div>\n      </div>\n\n      <hr style=\"border: none; border-top: 1px dashed #ccc; margin: 15px 0;\">\n      <label style=\"display: flex; align-items: center; cursor: pointer; margin-bottom: 20px; font-size: 13px; font-weight: bold; color: #0056b3;\">\n        <input type=\"checkbox\" id=\"merge-save-rule-cb\" style=\"margin-right: 8px;\">\n        この設定をルールとして保存して常時適用する\n      </label>\n\n      <div class=\"modal-actions\">\n        <button id=\"cancel-merge-btn\">キャンセル</button>\n        <button id=\"exec-merge-btn\" class=\"beta-btn\" style=\"color:white; margin-top:0;\">連携を実行する</button>\n      </div>\n    </div>\n  </div>\n  <div id=\"changelog-modal\" class=\"modal-overlay\" style=\"display: none;\">\n    <div class=\"modal-content\">\n      <h3>更新内容</h3>\n      <div id=\"changelog-content\" style=\"text-align: left; background: #f9f9f9; padding: 15px; border-radius: 4px; border: 1px solid #eee; margin: 15px 0; max-height: 300px; overflow-y: auto; white-space: pre-wrap; font-size: 13px; line-height: 1.6;\"></div>\n      <div class=\"modal-actions\">\n        <button id=\"close-changelog-btn\">閉じる</button>\n      </div>\n    </div>\n  </div>\n\n  <div id=\"about-modal\" class=\"modal-overlay\" style=\"display: none;\">\n    <div class=\"modal-content\" style=\"text-align: center; max-width: 450px;\">\n      <h3 style=\"margin-bottom: 10px;\">バージョン情報</h3>\n      <p id=\"app-version-text\" style=\"font-size: 16px; font-weight: bold; color: #333; margin-bottom: 20px;\">\n        スキリストマネージャー 読み込み中...\n      </p>\n      <div style=\"text-align: left; font-size: 13px; color: #555; background: #f9f9f9; padding: 15px; border-radius: 6px; border: 1px solid #eee; margin-bottom: 20px;\">\n        <p style=\"margin: 0 0 10px; font-weight:bold; text-align:center;\">配布ページ</p>\n        <div style=\"display: flex; gap: 10px; justify-content: center; margin-bottom: 15px;\">\n          <a href=\"https://q6neshop.booth.pm/items/7849548\" target=\"_blank\" class=\"booth-btn\">Booth</a>\n          <a href=\"https://n-e.fanbox.cc/posts/11212864\" target=\"_blank\" class=\"fanbox-btn\">FANBOX</a>\n        </div>\n        <hr style=\"border:none; border-top:1px solid #ddd; margin: 10px 0;\">\n        <div style=\"display: flex; align-items: center; justify-content: center; gap: 10px; margin-top: 10px;\">\n            <span style=\"font-weight:bold;\">ツール作者: NE</span>\n            <a href=\"https://x.com/VRC_NE\" target=\"_blank\" class=\"twitter-btn\">Twitter</a>\n        </div>\n      </div>\n      <a href=\"https://docs.google.com/forms/d/e/1FAIpQLSfFpIXfW2tkvMeSi4_F-Ddem5hTDaXDX4UfWEZ6NqT33sJoCA/viewform?usp=publish-editor\" target=\"_blank\" class=\"primary-btn\" style=\"text-decoration: none; line-height: 32px; display: block; margin-bottom: 10px;\">\n        ✉️ 問い合わせはこちら (Google Forms)\n      </a>\n      <div class=\"modal-actions\" style=\"justify-content: center;\">\n        <button id=\"close-about-btn\">閉じる</button>\n      </div>\n    </div>\n  </div>";

// ==== manager.js (extension logic, transformed - see README.md) ====
// ============================================================================
// 1. 設定 & 状態管理 (CONFIG & STATE)
// ============================================================================
const APP_CONFIG = {
    // ★★★ 配布時にここを書き換えてください ★★★
    // 'free'     : 無料版 (閲覧・整理のみ)
    // 'standard' : 通常版 (書き込み・編集・リンク機能)
    // 'full'     : 完全版 (一括登録含む全機能)
    // 'beta'     : β版   (新機能テスト用・全機能利用可)
    EDITION: 'beta', 

    RANKS: { free: 0, standard: 1, full: 2, beta: 3 },
    EDITION_NAMES: { free: '無料版', standard: '通常版', full: '完全版', beta: 'β版' },
    URLS: {
        BOOTH_ACCOUNTS: 'https://accounts.booth.pm',
        BOOTH_MAIN: 'https://booth.pm',
        PURCHASE_PAGE: 'https://q6neshop.booth.pm/items/7849548'
    },
    VERSION_CHECK_URL: "https://raw.githubusercontent.com/NE7221/Booth-Like-Manager/refs/heads/main/booth_manager_version.json"
};

let state = {
    lists: [], 
    items: [], 
    currentListId: 'all', 
    selectedItemIds: new Set(),
    viewMode: 'grid',
    serverSnapshot: {},
    searchQuery: '',
    sortOrder: 'date_desc',
    settings: { fastSync: false, autoSortSync: false, autoMergeRules: [] }
};

// ============================================================================
// 2. 初期化 & ガード (INIT & GUARD)
// ============================================================================
window.__skiManagerInit = async () => {
    await StorageManager.load();
    await Logic.cleanupDuplicates(true);
    Logic.applyAutoMergeRules();

    UIManager.renderAll();
    setupEventListeners();
    
    const btnGrid = getEl('btn-grid-view');
    const btnList = getEl('btn-list-view');
    if (btnGrid) btnGrid.addEventListener('click', () => UIManager.switchView('grid'));
    if (btnList) btnList.addEventListener('click', () => UIManager.switchView('list'));

    UpdateChecker.check();

    if (typeof BetaLogic !== 'undefined' && BetaLogic.init) {
        BetaLogic.init();
    } else {
        const searchInput = getEl('search-input');
        if (searchInput) { searchInput.disabled = true; searchInput.placeholder = ""; searchInput.style.display = 'none'; }
        const importBtn = getEl('import-public-list-btn');
        if (importBtn) importBtn.style.display = 'none';
        const mergeBtn = getEl('open-merge-modal-btn');
        if (mergeBtn) mergeBtn.style.display = 'none';
    }
};

const Guard = {
    require: (level, callback) => {
        const currentRank = APP_CONFIG.RANKS[APP_CONFIG.EDITION];
        const requiredRank = APP_CONFIG.RANKS[level];

        if (currentRank >= requiredRank) {
            callback();
        } else {
            const modal = getEl('premium-modal');
            const link = modal.querySelector('a');
            if(link) link.href = APP_CONFIG.URLS.PURCHASE_PAGE;
            const title = modal.querySelector('h3');
            const desc = modal.querySelector('p');

            if (level === 'beta') {
                if(title) title.textContent = '🧪 β版 限定機能';
                if(desc) desc.innerHTML = 'この機能は開発中のため、<br><strong>β版（テスター）</strong>のみ利用可能です。';
            } else if (level === 'full') {
                if(title) title.textContent = '🔒 完全版 限定機能';
                if(desc) desc.innerHTML = 'この機能を使用するには、<br><strong>完全版</strong>へのアップグレードが必要です。';
            } else {
                if(title) title.textContent = '🔒 有料版 限定機能';
                if(desc) desc.innerHTML = 'この機能を使用するには、<br><strong>通常版</strong> 以上のアップグレードが必要です。';
            }
            modal.style.display = 'flex';
        }
    }
};

const getEl = (id) => { const root = document.getElementById('ski-manager-overlay'); if (root) { const scoped = root.querySelector('#' + id); if (scoped) return scoped; } return document.getElementById(id); };
const getVal = (id) => { const el = getEl(id); return el ? el.value : null; };
const bindClick = (id, func) => { const el = getEl(id); if(el) el.onclick = func; };

const parsePrice = (priceStr) => {
    if (!priceStr) return 0;
    return parseInt(priceStr.replace(/[^\d]/g, ''), 10) || 0;
};

const getItemSortIndex = (item) => {
    if (!item || !item.id) return 0;
    const idStr = String(item.id);
    if (idStr.startsWith('man-')) {
        const parts = idStr.split('-');
        return parts.length > 1 ? Number(parts[1]) : 0;
    }
    return Number(idStr) || 0;
};

const UpdateChecker = {
    check: async () => {
        try {
            if (!APP_CONFIG.VERSION_CHECK_URL) return;
            const response = await fetch(APP_CONFIG.VERSION_CHECK_URL);
            if (!response.ok) return;
            const remoteJson = await response.json();
            const editionData = remoteJson[APP_CONFIG.EDITION];
            if (!editionData || !editionData.version) return;

            const localVersion = __skiChrome.runtime.getManifest().version;
            if (UpdateChecker.isNewer(editionData.version, localVersion)) {
                UpdateChecker.showNotification(editionData.version, editionData.url, editionData.changelog);
            }
        } catch (e) { console.error("Update check failed:", e); }
    },
    isNewer: (remote, local) => {
        const rParts = remote.split('.').map(Number);
        const lParts = local.split('.').map(Number);
        for (let i = 0; i < Math.max(rParts.length, lParts.length); i++) {
            const r = rParts[i] || 0; const l = lParts[i] || 0;
            if (r > l) return true; if (r < l) return false;
        }
        return false;
    },
    showNotification: (ver, url, changelogText) => {
        const bar = getEl('update-notification');
        const verSpan = getEl('new-version-num');
        const link = getEl('update-link');
        const infoBtn = getEl('show-changelog-btn');
        const closeBtn = getEl('close-update-btn');
        if(bar && verSpan && link) {
            verSpan.textContent = ver; link.href = url || APP_CONFIG.URLS.PURCHASE_PAGE;
            if (changelogText) {
                infoBtn.style.display = 'inline-block';
                infoBtn.onclick = () => {
                    const content = getEl('changelog-content');
                    if (content) content.textContent = changelogText;
                    getEl('changelog-modal').style.display = 'flex';
                };
            } else { infoBtn.style.display = 'none'; }
            bar.style.display = 'flex';
            if(closeBtn) closeBtn.onclick = () => bar.style.display = 'none';
        }
    }
};

const getDisplayItems = () => {
    let result = state.items.filter(i => {
        let inList = false;
        if (state.currentListId === 'all') inList = true;
        else if (state.currentListId === 'uncategorized') inList = (i.listIds.length === 0);
        else inList = i.listIds.includes(state.currentListId);
        if (!inList) return false;
        if (state.searchQuery) {
            const q = state.searchQuery;
            const matchTitle = i.title && i.title.toLowerCase().includes(q);
            const matchShop = i.shopName && i.shopName.toLowerCase().includes(q);
            return matchTitle || matchShop;
        }
        return true;
    });

    // ソートキーの事前計算 (比較ごとのindexOf・文字列パース回避)
    const sortOrder = state.sortOrder;
    let keyMap = null;
    if (sortOrder === 'date_desc' || sortOrder === 'date_asc') {
        keyMap = new Map();
        state.items.forEach((item, idx) => keyMap.set(item, idx));
    } else if (sortOrder === 'id_desc' || sortOrder === 'id_asc') {
        keyMap = new Map(result.map(item => [item, getItemSortIndex(item)]));
    } else if (sortOrder === 'price_desc' || sortOrder === 'price_asc') {
        keyMap = new Map(result.map(item => [item, parsePrice(item.price)]));
    }
    if (keyMap) {
        result.sort((a, b) => {
            const diff = keyMap.get(a) - keyMap.get(b);
            if (sortOrder === 'date_desc') return diff;
            if (sortOrder === 'date_asc') return -diff;
            if (sortOrder === 'id_desc' || sortOrder === 'price_desc') return -diff;
            return diff;
        });
    }
    return result;
};

const TabUtils = {
    markAsBusy: async (tabId) => {
        for (let i = 0; i < 10; i++) {
            try {
                await __skiChrome.scripting.executeScript({
                    target: { tabId: tabId },
                    func: () => {
                        document.title = "⚠️データ通信中...⚠️";
                        if (!document.body) throw new Error("Body not ready");
                        const div = document.createElement('div');
                        Object.assign(div.style, {
                            position: 'fixed', top: '0', left: '0', width: '100%', height: '100%',
                            backgroundColor: 'rgba(200, 0, 0, 0.9)', zIndex: '2147483647',
                            color: 'white', display: 'flex', flexDirection: 'column',
                            justifyContent: 'center', alignItems: 'center', textAlign: 'center',
                            fontFamily: 'sans-serif', pointerEvents: 'auto', cursor: 'wait'
                        });
                        div.innerHTML = `
                            <h1 style="font-size: 32px; margin-bottom: 20px;">⚠️ 処理中</h1>
                            <p style="font-size: 18px; line-height: 1.6;">
                                BOOTHスキリストマネージャーが動作中です。<br>処理が完了して自動で閉じるまで、<br><strong>このタブを閉じないでください。</strong>
                            </p>`;
                        document.body.appendChild(div);
                    }
                });
                return;
            } catch (e) { await new Promise(r => setTimeout(r, 1000)); }
        }
    }
};

// ============================================================================
// 3. イベントハンドラ (EVENTS)
// ============================================================================
function setupEventListeners() {
    bindClick('about-app-btn', () => {
        const ver = __skiChrome.runtime.getManifest().version;
        const edition = APP_CONFIG.EDITION_NAMES[APP_CONFIG.EDITION] || APP_CONFIG.EDITION;
        const textEl = getEl('app-version-text');
        if(textEl) textEl.textContent = `スキリストマネージャー${edition} ver.${ver}`;
        getEl('about-modal').style.display = 'flex';
    });
    bindClick('close-about-btn', () => getEl('about-modal').style.display = 'none');
    bindClick('close-changelog-btn', () => getEl('changelog-modal').style.display = 'none');

    const sortSelect = getEl('sort-select');
    if (sortSelect) { sortSelect.onchange = (e) => { state.sortOrder = e.target.value; UIManager.renderItems(); }; }

    bindClick('select-all-btn', () => {
        const targets = getDisplayItems();
        targets.forEach(i => state.selectedItemIds.add(i.id));
        UIManager.renderItems(); UIManager.updateRightPane();
    });
    bindClick('deselect-all-btn', () => {
        state.selectedItemIds.clear();
        UIManager.renderItems(); UIManager.updateRightPane();
    });
    bindClick('sync-booth-btn', () => Logic.fetchBoothLikes(state.currentListId));
    bindClick('refresh-lists-btn', async () => {
        if(!confirm("Boothサーバー上のリスト一覧を取得し、ローカルのリスト構成を同期します。\n（サーバーにないリストは削除されます）")) return;
        await Logic.syncListStructure();
    });
    
    bindClick('add-to-list-btn', async () => {
        const tid = getVal('target-list-select'); if(!tid || state.selectedItemIds.size===0) return;
        state.items.forEach(i => { if(state.selectedItemIds.has(i.id) && !i.listIds.includes(tid)) i.listIds.push(tid); });
        Logic.applyAutoMergeRules();
        await StorageManager.saveAndRender("追加しました");
    });
    bindClick('move-to-list-btn', async () => {
        const tid = getVal('target-list-select'); if(!tid || state.selectedItemIds.size===0 || state.currentListId==='all') return;
        state.items.forEach(i => { 
            if(state.selectedItemIds.has(i.id)) {
                if(!i.listIds.includes(tid)) i.listIds.push(tid);
                i.listIds = i.listIds.filter(x => x !== state.currentListId);
            }
        });
        Logic.applyAutoMergeRules();
        await StorageManager.saveAndRender("移動しました");
    });
    bindClick('remove-from-list-btn', async () => {
        if(state.currentListId==='all' || state.currentListId==='uncategorized') return;
        state.items.forEach(i => { if(state.selectedItemIds.has(i.id)) i.listIds = i.listIds.filter(x => x !== state.currentListId); });
        Logic.applyAutoMergeRules();
        await StorageManager.saveAndRender();
    });

    bindClick('edit-list-btn', () => {
        Guard.require('standard', () => {
            if(state.currentListId === 'all' || state.currentListId === 'uncategorized') return;
            window.open(`${APP_CONFIG.URLS.BOOTH_ACCOUNTS}/wish_list_names/${state.currentListId}/settings`, '_blank');
        });
    });
    bindClick('delete-items-btn', () => {
        Guard.require('standard', async () => {
            if(state.selectedItemIds.size===0) return;
            const targetIds = [];
            state.items.forEach(i => { if(state.selectedItemIds.has(i.id)) targetIds.push(i.id); });
            if (typeof StandardLogic !== 'undefined') await StandardLogic.executeGlobalUnlike(targetIds);
        });
    });
    bindClick('push-to-booth-btn', () => {
        Guard.require('standard', () => {
            if (typeof StandardLogic !== 'undefined') StandardLogic.executePushToBooth(state.currentListId);
        });
    });

    bindClick('open-bulk-modal-btn', () => {
        Guard.require('full', () => { getEl('bulk-urls').value = ''; getEl('bulk-modal').style.display = 'flex'; });
    });
    bindClick('exec-bulk-btn', async () => { if (typeof FullLogic !== 'undefined') await FullLogic.executeBulkImport(); });
    bindClick('cancel-bulk-btn', () => getEl('bulk-modal').style.display='none');
    
    bindClick('close-premium-btn', () => getEl('premium-modal').style.display = 'none');
    const premiumModal = getEl('premium-modal');
    if (premiumModal) premiumModal.onclick = (e) => { if(e.target===premiumModal) premiumModal.style.display='none'; };
}

// ============================================================================
// 4. UIマネージャー (UI)
// ============================================================================
const UIManager = {
    switchView: (mode) => {
        state.viewMode = mode;
        const gridEl = getEl('items-grid'); const btnGrid = getEl('btn-grid-view'); const btnList = getEl('btn-list-view');
        if (!gridEl) return;
        if (mode === 'grid') {
            gridEl.classList.remove('mode-list'); gridEl.classList.add('mode-grid');
            if(btnGrid) btnGrid.classList.add('active'); if(btnList) btnList.classList.remove('active');
        } else {
            gridEl.classList.remove('mode-grid'); gridEl.classList.add('mode-list');
            if(btnList) btnList.classList.add('active'); if(btnGrid) btnGrid.classList.remove('active');
        }
        UIManager.renderItems(); 
    },
    renderAll: () => {
        UIManager.renderLists();
        UIManager.renderHeader();
        UIManager.renderItems();
        UIManager.updateRightPane();
    },
    renderHeader: () => {
        const titleArea = getEl('current-list-title');
        let name = 'すべて', count = 0;
        if (state.currentListId === 'all') { count = state.items.length; }
        else if (state.currentListId === 'uncategorized') { name = '未分類'; count = state.items.filter(i => i.listIds.length === 0).length; } 
        else { const l = state.lists.find(x => x.id === state.currentListId); if(l) name = l.name; count = state.items.filter(i => i.listIds.includes(state.currentListId)).length; }
        if(titleArea) titleArea.innerHTML = `${name} <span style="font-weight:normal; font-size:14px; color:#888; margin-left:10px;">(${count})</span>`;
    },
    renderLists: () => {
        const container = getEl('list-container'); const select = getEl('target-list-select');
        if(!container) return; container.innerHTML = ''; if(select) select.innerHTML = '<option value="">リストを選択...</option>';
        const createItem = (id, name, count) => {
            const li = document.createElement('li'); li.className = `list-item ${state.currentListId === id ? 'active' : ''}`;
            li.textContent = `${name} (${count})`;
            li.onclick = () => { state.currentListId = id; state.selectedItemIds.clear(); UIManager.renderAll(); };
            container.appendChild(li);
        };
        // 件数の集計 (リストごとの全件filterを1回の走査に集約)
        const listCounts = new Map();
        let uncategorizedCount = 0;
        state.items.forEach(i => {
            if (i.listIds.length === 0) uncategorizedCount++;
            i.listIds.forEach(lid => listCounts.set(lid, (listCounts.get(lid) || 0) + 1));
        });
        createItem('all', 'すべて', state.items.length);
        createItem('uncategorized', '未分類', uncategorizedCount);
        state.lists.forEach(l => {
            const c = listCounts.get(l.id) || 0;
            createItem(l.id, l.name, c);
            if(l.id !== state.currentListId && select) { const op = document.createElement('option'); op.value = l.id; op.textContent = l.name; select.appendChild(op); }
        });
    },
    renderItems: () => {
        const container = getEl('items-grid'); if(!container) return;
        container.innerHTML = ''; container.className = (state.viewMode === 'grid') ? 'items-grid mode-grid' : 'items-grid mode-list';
        const displayItems = getDisplayItems();
        const renderer = (state.viewMode === 'grid') ? UIManager.renderGridView : UIManager.renderListView;
        renderer(container, displayItems);
    },
    renderGridView: (container, items) => {
        items.forEach(item => {
            const card = document.createElement('div'); card.className = `item-card ${state.selectedItemIds.has(item.id) ? 'selected' : ''}`; card.onclick = () => UIManager.toggleSelection(item.id);
            if (state.currentListId === 'all' && item.listIds.length > 0) {
                const myLists = item.listIds.map(lid => state.lists.find(l => l.id === lid)).filter(l=>l);
                const badge = document.createElement('div'); badge.className = 'card-badge';
                let showBadge = false, showOverlay = false;
                if (myLists.length > 1) { badge.textContent = '複数リスト'; showBadge=true; showOverlay=true; }
                else if (myLists.length === 1) { badge.textContent = myLists[0].name; showBadge=true; }
                if(showBadge) {
                    card.appendChild(badge);
                    if(showOverlay) {
                        const ov = document.createElement('div'); ov.className = 'card-lists-overlay';
                        myLists.forEach(l => { const tag = document.createElement('span'); tag.className = 'overlay-list-tag'; tag.textContent = l.name; ov.appendChild(tag); });
                        card.appendChild(ov);
                    }
                }
            }
            const img = document.createElement('img'); img.className = 'item-img'; img.src = item.image || 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';
            const infoOverlay = document.createElement('div'); infoOverlay.className = 'item-info-overlay';
            infoOverlay.innerHTML = `<div class="item-shop">${item.shopName || 'Unknown'}</div><div class="info-row-bottom"><span class="item-price">${item.price}</span><span class="item-title">${item.title}</span></div>`;
            card.appendChild(img); card.appendChild(infoOverlay); container.appendChild(card);
        });
    },
    renderListView: (container, items) => {
        items.forEach(item => {
            const card = document.createElement('div'); card.className = `item-card ${state.selectedItemIds.has(item.id) ? 'selected' : ''}`; card.onclick = () => UIManager.toggleSelection(item.id);
            const img = document.createElement('img'); img.className = 'item-img'; img.src = item.image || 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';
            const infoCol = document.createElement('div'); infoCol.className = 'list-info-col';
            infoCol.innerHTML = `<div class="item-title">${item.title}</div><div class="item-price">${item.price}</div>`;
            const shop = document.createElement('div'); shop.className = 'item-shop'; shop.textContent = item.shopName;
            const tagsArea = document.createElement('div'); tagsArea.className = 'list-tags-area';
            item.listIds.forEach(lid => { const l = state.lists.find(x => x.id === lid); if(l) { const tag = document.createElement('span'); tag.className = 'list-tag'; tag.textContent = l.name; tagsArea.appendChild(tag); }});
            const btnLink = document.createElement('a'); btnLink.className = 'id-btn'; btnLink.textContent = item.id;
            btnLink.onclick = (e) => { e.stopPropagation(); e.preventDefault(); Guard.require('standard', () => window.open(item.url, '_blank')); };
            card.appendChild(img); card.appendChild(infoCol); card.appendChild(shop); card.appendChild(tagsArea); card.appendChild(btnLink); container.appendChild(card);
        });
    },
    updateRightPane: () => {
        getEl('selected-count').textContent = state.selectedItemIds.size;
        const isSystemList = (state.currentListId === 'all' || state.currentListId === 'uncategorized');
        const isLocalList = String(state.currentListId).startsWith('loc-');
        const editListBtn = getEl('edit-list-btn'); const delItemsBtn = getEl('delete-items-btn'); const removeBtn = getEl('remove-from-list-btn'); const pushBtn = getEl('push-to-booth-btn');
        if (isSystemList || isLocalList) { delItemsBtn.style.display = 'block'; removeBtn.style.display = 'none'; editListBtn.style.display = 'none'; if(isLocalList) pushBtn.style.display = 'none'; else pushBtn.style.display = 'block'; } 
        else { delItemsBtn.style.display = 'none'; removeBtn.style.display = 'block'; editListBtn.style.display = 'block'; pushBtn.style.display = 'block'; }
        const moveBtn = getEl('move-to-list-btn'); moveBtn.disabled = (state.currentListId === 'all' || state.currentListId === 'uncategorized');
        
        const orderBtn = getEl('sync-order-btn');
        if (orderBtn) {
            if (state.currentListId === 'all' && APP_CONFIG.RANKS[APP_CONFIG.EDITION] >= APP_CONFIG.RANKS['beta']) {
                orderBtn.style.display = 'block';
            } else {
                orderBtn.style.display = 'none';
            }
        }
    },
    toggleSelection: (id) => {
        if (state.selectedItemIds.has(id)) state.selectedItemIds.delete(id); else state.selectedItemIds.add(id);
        UIManager.renderItems(); UIManager.updateRightPane();
    }
};

const StorageManager = {
    load: async () => {
        return new Promise((resolve) => {
            __skiChrome.storage.local.get(['booth_manager_data'], (result) => {
                if (result.booth_manager_data) {
                    state.lists = result.booth_manager_data.lists || [];
                    state.items = result.booth_manager_data.items || [];
                    state.serverSnapshot = result.booth_manager_data.serverSnapshot || {};
                    if (result.booth_manager_data.settings) {
                        state.settings = { ...state.settings, ...result.booth_manager_data.settings };
                    }
                    if (!state.settings.autoMergeRules) state.settings.autoMergeRules = [];
                }
                resolve();
            });
        });
    },
    save: async () => {
        const data = { lists: state.lists, items: state.items, serverSnapshot: state.serverSnapshot, settings: state.settings };
        return new Promise((resolve) => __skiChrome.storage.local.set({ 'booth_manager_data': data }, resolve));
    },
    saveAndRender: async (msg = null) => {
        await StorageManager.save();
        state.selectedItemIds.clear();
        UIManager.renderAll();
        if(msg) alert(msg);
    }
};

// ============================================================================
// 5. Freeロジック (Logic)
// ============================================================================
const Logic = {
    syncListStructure: async () => {
        const btn = getEl('refresh-lists-btn'); const originalText = btn.textContent;
        btn.disabled = true; btn.textContent = "更新中..."; let workTabId = null;
        try {
            const tab = await __skiChrome.tabs.create({ url: `${APP_CONFIG.URLS.BOOTH_ACCOUNTS}/wish_lists`, active: false }); workTabId = tab.id; await TabUtils.markAsBusy(workTabId); await new Promise(r => setTimeout(r, 3000));
            const results = await __skiChrome.scripting.executeScript({ target: { tabId: workTabId }, func: ApiFetch.listNames });
            if (results[0].result && !results[0].result.error) {
                const serverLists = results[0].result;
                state.lists = serverLists.map(l => ({ id: String(l.code), name: l.name }));
                const validListIds = new Set(state.lists.map(l => l.id));
                state.items.forEach(item => { item.listIds = item.listIds.filter(lid => validListIds.has(lid)); });
                await StorageManager.saveAndRender("リスト構成を同期しました。");
            } else { throw new Error("リスト取得失敗"); }
        } catch (err) { alert("エラー: " + err.message); } finally { if (workTabId) __skiChrome.tabs.remove(workTabId); btn.disabled = false; btn.textContent = originalText; }
    },

    // ▼▼▼ 連携1件分の適用ロジック (自動ルール・即時実行で共用) ▼▼▼
    applyLinkageRule: (linkage) => {
        if (!linkage) return 0;
        let totalAffected = 0;

        if (linkage.mode === 'exclude') {
            if (!linkage.sourceId || !Array.isArray(linkage.targetIds) || linkage.targetIds.length === 0) return 0;
            const targetSet = new Set(linkage.targetIds);
            state.items.forEach(item => {
                if (!item.listIds.includes(linkage.sourceId)) return;
                const beforeLen = item.listIds.length;
                item.listIds = item.listIds.filter(lid => !targetSet.has(lid));
                if (item.listIds.length !== beforeLen) totalAffected++;
            });
            return totalAffected;
        }

        if (!Array.isArray(linkage.sourceIds) || linkage.sourceIds.length === 0 || !linkage.targetId) return 0;
        const sourceSet = new Set(linkage.sourceIds);
        state.items.forEach(item => {
            const hasSource = item.listIds.some(lid => sourceSet.has(lid));
            let changed = false;

            if (linkage.mode === 'merge') {
                if (hasSource) {
                    if (!item.listIds.includes(linkage.targetId)) {
                        item.listIds.push(linkage.targetId);
                        changed = true;
                    }
                    if (linkage.isRemoveSource) {
                        const beforeLen = item.listIds.length;
                        item.listIds = item.listIds.filter(lid => lid === linkage.targetId || !sourceSet.has(lid));
                        if (item.listIds.length !== beforeLen) changed = true;
                    }
                }
            } else if (linkage.mode === 'sync') {
                // 同期モードでは isRemoveSource を適用しない (外すと次回適用時に同期で対象からも消えるため)
                if (hasSource && !item.listIds.includes(linkage.targetId)) {
                    item.listIds.push(linkage.targetId);
                    changed = true;
                } else if (!hasSource && item.listIds.includes(linkage.targetId)) {
                    item.listIds = item.listIds.filter(lid => lid !== linkage.targetId);
                    changed = true;
                }
            }
            if (changed) totalAffected++;
        });
        return totalAffected;
    },

    // ▼▼▼ 自動化ルールの適用ロジック (排他モード対応) ▼▼▼
    applyAutoMergeRules: () => {
        if (!state.settings.autoMergeRules || state.settings.autoMergeRules.length === 0) return 0;
        let totalAffected = 0;
        state.settings.autoMergeRules.forEach(rule => {
            totalAffected += Logic.applyLinkageRule(rule);
        });
        return totalAffected;
    },

    fetchBoothLikes: async (targetListId = null) => {
        const btn = getEl('sync-booth-btn'); const progressArea = getEl('sync-progress-area'); const originalText = btn.textContent;
        btn.disabled = true; btn.textContent = "読込中..."; progressArea.style.display = 'block';
        const updateProgress = (text) => { progressArea.innerHTML = text; };
        
        let existingItemsMap = new Map(); 
        state.items.forEach(i => existingItemsMap.set(i.id, i));
        let newlyFetchedItems = []; 
        let workTabId = null;

        try {
            updateProgress("ログイン確認中..."); const tab = await __skiChrome.tabs.create({ url: `${APP_CONFIG.URLS.BOOTH_ACCOUNTS}/wish_lists`, active: false }); workTabId = tab.id; await TabUtils.markAsBusy(workTabId); await new Promise(r => setTimeout(r, 3000));
            updateProgress("リスト定義取得..."); const listDefResult = await __skiChrome.scripting.executeScript({ target: { tabId: workTabId }, func: ApiFetch.listNames });
            let fetchedLists = (listDefResult[0].result && !listDefResult[0].result.error) ? listDefResult[0].result : [];
            let tasks = [];
            if (!targetListId || targetListId === 'all') { tasks = fetchedLists.map(l => ({ type: 'list', code: l.code, name: l.name })); tasks.push({ type: 'uncategorized', code: null, name: '未分類' }); } 
            else if (targetListId === 'uncategorized') { tasks.push({ type: 'uncategorized', code: null, name: '未分類' }); } 
            else { const targetList = fetchedLists.find(l => String(l.code) === String(targetListId)); if (targetList) tasks.push({ type: 'list', code: targetList.code, name: targetList.name }); }
            
            for (const task of tasks) {
                let currentPage = 1, totalPages = 1; const foundIdsInThisTask = new Set();
                let breakTask = false;

                do {
                    updateProgress(`読込中: <strong>${task.name}</strong><br>Page ${currentPage} / ${totalPages}`);
                    const results = await __skiChrome.scripting.executeScript({ target: { tabId: workTabId }, func: ApiFetch.listItems, args: [task.code, currentPage, task.type === 'uncategorized'] });
                    const response = results[0].result; if (!response || response.error) break;
                    let rawItems = Array.isArray(response) ? response : (response.items || response.wish_list_name_items || []);
                    if (response.pagination) totalPages = parseInt(response.pagination.total_pages, 10) || 1; else if (response.total_pages) totalPages = parseInt(response.total_pages, 10) || 1;
                    if (rawItems.length === 0) break;

                    let shouldBreakForFastSync = false;

                    rawItems.forEach(i => {
                        const id = String(i.id); foundIdsInThisTask.add(id); 
                        let item = existingItemsMap.get(id);

                        const latestTitle = i.name || "No Title";
                        const latestPrice = i.price ? String(i.price) : "";
                        const latestImage = (i.thumbnail_image_urls && i.thumbnail_image_urls[0]) ? i.thumbnail_image_urls[0] : "";
                        const latestShopName = (i.shop) ? i.shop.name : "";
                        const latestShopUrl = (i.shop) ? i.shop.url : "";
                        
                        if (!item) {
                            item = { id: id, title: latestTitle, price: latestPrice, image: latestImage, url: i.shop_item_url || `${APP_CONFIG.URLS.BOOTH_MAIN}/items/${i.id}`, shopName: latestShopName, shopUrl: latestShopUrl, listIds: [] };
                            newlyFetchedItems.push(item);
                            existingItemsMap.set(id, item);
                        } else {
                            if (item.title !== latestTitle) item.title = latestTitle;
                            if (item.image !== latestImage) item.image = latestImage;
                            if (item.price !== latestPrice) item.price = latestPrice;
                            if (item.shopName !== latestShopName) item.shopName = latestShopName;
                            if (item.shopUrl !== latestShopUrl) item.shopUrl = latestShopUrl;

                            if (state.settings.fastSync) shouldBreakForFastSync = true;
                        }
                        if (task.type === 'list' && !item.listIds.includes(task.code)) item.listIds.push(task.code);
                    });

                    if (state.settings.fastSync && shouldBreakForFastSync) { breakTask = true; break; }
                    currentPage++; await new Promise(r => setTimeout(r, 600));
                } while (currentPage <= totalPages);
                
                if (!breakTask) {
                    if (task.type === 'list') { existingItemsMap.forEach(item => { if (item.listIds.includes(task.code) && !foundIdsInThisTask.has(item.id)) { item.listIds = item.listIds.filter(lid => lid !== task.code); } }); } 
                    else if (task.type === 'uncategorized') { existingItemsMap.forEach((item, key) => { if (item.listIds.length === 0 && !foundIdsInThisTask.has(item.id)) { existingItemsMap.delete(key); } }); }
                }
            }
            if ((!targetListId || targetListId === 'all') && fetchedLists.length > 0) { state.lists = fetchedLists.map(l => ({ id: String(l.code), name: l.name })); }
            
            let finalItems = [...newlyFetchedItems];
            state.items.forEach(i => { if (existingItemsMap.has(i.id)) finalItems.push(existingItemsMap.get(i.id)); });
            state.items = finalItems;

            state.serverSnapshot = {}; state.items.forEach(item => { state.serverSnapshot[item.id] = [...item.listIds]; });
            await Logic.cleanupDuplicates(true);

            Logic.applyAutoMergeRules();

            if (state.settings.autoSortSync && (!targetListId || targetListId === 'all') && typeof BetaLogic !== 'undefined') {
                updateProgress("最後の仕上げ：順番を同期中...");
                await BetaLogic.executeOrderSync(workTabId, updateProgress);
            }

            await StorageManager.saveAndRender(); 
            updateProgress(`完了！<br>全 ${state.items.length} 件`); setTimeout(() => { progressArea.style.display = 'none'; }, 3000);
        } catch (err) { console.error(err); updateProgress(`エラー: ${err.message}`); alert("同期エラー"); } 
        finally { if (workTabId) __skiChrome.tabs.remove(workTabId); btn.disabled = false; btn.textContent = originalText; }
    },

    cleanupDuplicates: async (silent = false) => {
        let removedCount = 0;
        let urlMap = new Map();
        state.items.forEach(item => {
            let pureUrl = item.url.split('?')[0];
            pureUrl = pureUrl.replace('booth.pm/ja/items/', 'booth.pm/items/').replace('booth.pm/ko/items/', 'booth.pm/items/').replace('booth.pm/en/items/', 'booth.pm/items/').replace('booth.pm/zh-cn/items/', 'booth.pm/items/').replace('booth.pm/zh-tw/items/', 'booth.pm/items/');
            if (urlMap.has(pureUrl)) {
                let existing = urlMap.get(pureUrl);
                item.listIds.forEach(lid => { if (!existing.listIds.includes(lid)) existing.listIds.push(lid); });
                const existingIsMan = String(existing.id).startsWith('man-');
                const newIsNum = !String(item.id).startsWith('man-');
                if (existingIsMan && newIsNum) { item.listIds = existing.listIds; urlMap.set(pureUrl, item); }
                removedCount++;
            } else { urlMap.set(pureUrl, item); }
        });
        let currentItems = Array.from(urlMap.values());
        let titleMap = new Map();
        let finalItems = [];
        currentItems.forEach(item => {
            const title = item.title.trim();
            if (title === '手動登録アイテム' || title === 'No Title') { finalItems.push(item); return; }
            if (titleMap.has(title)) {
                let existing = titleMap.get(title);
                const existingIsMan = String(existing.id).startsWith('man-');
                const newIsMan = String(item.id).startsWith('man-');
                if (existingIsMan !== newIsMan) {
                    item.listIds.forEach(lid => { if (!existing.listIds.includes(lid)) existing.listIds.push(lid); });
                    if (existingIsMan && !newIsMan) { item.listIds = existing.listIds; titleMap.set(title, item); }
                    removedCount++;
                } else { finalItems.push(item); }
            } else { titleMap.set(title, item); }
        });
        titleMap.forEach(item => finalItems.push(item));

        const orderMap = new Map();
        state.items.forEach((it, index) => orderMap.set(it.id, index));
        finalItems.sort((a, b) => (orderMap.get(a.id) || 0) - (orderMap.get(b.id) || 0));

        if (removedCount > 0) { state.items = finalItems; await StorageManager.save(); if (!silent) alert(`${removedCount} 件の重複・仮登録アイテムを整理・統合しました。`); } 
        else { if (!silent) alert("重複アイテムは見つかりませんでした。"); }
    }
};

const ApiFetch = {
    listNames: async () => {
        try { const res = await fetch('https://accounts.booth.pm/wish_list_names.json', { headers: { 'X-Requested-With': 'XMLHttpRequest' } }); return await res.json(); } catch(e) { return { error: true, msg: e.toString() }; }
    },
    listItems: async (listCode, page, isUncategorized) => {
        try { let url = `https://accounts.booth.pm/wish_list_name_items.json?page=${page}`; if (isUncategorized) url += '&uncategorized=true'; else if (listCode) url += `&wish_list_name_code=${listCode}`; const res = await fetch(url, { headers: { 'X-Requested-With': 'XMLHttpRequest' } }); return await res.json(); } catch (e) { return { error: true, msg: e.toString() }; }
    },
    getCsrfToken: () => { const meta = document.querySelector('meta[name="csrf-token"]'); return meta ? meta.content : null; }
};

// ┌────────────────────────────────────────────────────────────────────────┐
// │  ▼▼▼ Standard版 / Full版 / Beta版 専用コード ▼▼▼                         │
// └────────────────────────────────────────────────────────────────────────┘

const StandardLogic = {
    executeGlobalUnlike: async (targetItemIds) => {
        const progressArea = getEl('sync-progress-area'); progressArea.style.display = 'block'; const showProgress = (msg) => { progressArea.textContent = msg; };
        let workTabId = null;
        try {
            const tab = await __skiChrome.tabs.create({ url: APP_CONFIG.URLS.BOOTH_MAIN, active: false }); workTabId = tab.id; await TabUtils.markAsBusy(workTabId); await new Promise(r => setTimeout(r, 3000));
            const csrfToken = await __skiChrome.scripting.executeScript({ target: { tabId: workTabId }, func: ApiFetch.getCsrfToken });
            for (let i = 0; i < targetItemIds.length; i++) {
                const itemId = targetItemIds[i]; showProgress(`削除中... (${i + 1}/${targetItemIds.length})`);
                await __skiChrome.scripting.executeScript({ target: { tabId: workTabId }, func: ApiWrite.unlikeItem, args: [itemId, csrfToken[0].result] });
                state.items = state.items.filter(it => it.id !== itemId); delete state.serverSnapshot[itemId]; await new Promise(r => setTimeout(r, 1000));
            }
            await StorageManager.saveAndRender("削除完了");
        } catch (err) { alert("削除エラー: " + err.message); } finally { if (workTabId) __skiChrome.tabs.remove(workTabId); progressArea.style.display = 'none'; }
    },
    executePushToBooth: async (targetListId) => {
        const btn = getEl('push-to-booth-btn'); const progressArea = getEl('sync-progress-area'); const originalText = btn.textContent;
        btn.disabled = true; btn.textContent = "反映中..."; progressArea.style.display = 'block'; const updateProgress = (text) => { progressArea.innerHTML = text; };
        let targetLists = [];
        if (targetListId === 'all') { targetLists = state.lists.map(l => ({ id: l.id, name: l.name, type: 'list' })); targetLists.push({ id: 'uncategorized', name: '未分類', type: 'uncategorized' }); } 
        else if (targetListId === 'uncategorized') { targetLists.push({ id: 'uncategorized', name: '未分類', type: 'uncategorized' }); } 
        else { const l = state.lists.find(x => x.id === targetListId); if (l) targetLists.push({ id: l.id, name: l.name, type: 'list' }); }
        if (!confirm(`前回同期時のデータと比較し、ローカルでの変更をBoothサーバーに反映させますか？\n対象: ${targetLists.map(l=>l.name).join(', ')}`)) { btn.disabled = false; btn.textContent = originalText; progressArea.style.display = 'none'; return; }
        let workTabId = null; let workTabUrl = '';
        const ensureTab = async (type) => {
            const targetUrl = (type === 'uncategorized') ? APP_CONFIG.URLS.BOOTH_MAIN : `${APP_CONFIG.URLS.BOOTH_ACCOUNTS}/wish_lists`;
            const isSameOrigin = (url1, url2) => { try { return new URL(url1).origin === new URL(url2).origin; } catch (e) { return false; } };
            if (!workTabId || !isSameOrigin(workTabUrl, targetUrl)) { if(workTabId) __skiChrome.tabs.remove(workTabId); const tab = await __skiChrome.tabs.create({ url: targetUrl, active: false }); workTabId = tab.id; workTabUrl = targetUrl; await TabUtils.markAsBusy(workTabId); await new Promise(r => setTimeout(r, 3000)); } return workTabId;
        };
        try {
            updateProgress("準備中..."); let itemsToLikeFirst = new Set();
            targetLists.forEach(task => { state.items.forEach(localItem => { const isTarget = (task.type === 'list') ? localItem.listIds.includes(task.id) : (localItem.listIds.length === 0); if (isTarget && !state.serverSnapshot[localItem.id]) itemsToLikeFirst.add(localItem.id); }); });
            if (itemsToLikeFirst.size > 0) {
                updateProgress(`未登録アイテムのスキ！を実行中 (${itemsToLikeFirst.size}件)...`); const tabId = await ensureTab('uncategorized'); const csrfTokenRes = await __skiChrome.scripting.executeScript({ target: { tabId }, func: ApiFetch.getCsrfToken }); const csrfToken = csrfTokenRes[0].result;
                let count = 0; for (const itemId of itemsToLikeFirst) { count++; updateProgress(`先行スキ登録: ${count}/${itemsToLikeFirst.size}`); await __skiChrome.scripting.executeScript({ target: { tabId }, func: ApiWrite.likeItem, args: [itemId, csrfToken] }); state.serverSnapshot[itemId] = []; await new Promise(r => setTimeout(r, 1000)); }
            }
            for (const task of targetLists) {
                updateProgress(`差分チェック: ${task.name}...`); let toAdd = [], toRemove = [];
                state.items.forEach(localItem => { const id = localItem.id; const localInList = (task.type === 'list') ? localItem.listIds.includes(task.id) : (localItem.listIds.length === 0); const serverListIds = state.serverSnapshot[id] || []; const serverInList = (task.type === 'list') ? serverListIds.includes(task.id) : (serverListIds.length === 0); if (localInList && !serverInList) toAdd.push(id); else if (!localInList && serverInList) toRemove.push(id); });
                Object.keys(state.serverSnapshot).forEach(snapId => { if (!state.items.find(i => i.id === snapId)) { const snapListIds = state.serverSnapshot[snapId]; const serverInList = (task.type === 'list') ? snapListIds.includes(task.id) : (snapListIds.length === 0); if (serverInList) toRemove.push(snapId); } });
                if (toAdd.length === 0 && toRemove.length === 0) continue;
                const tabId = await ensureTab(task.type); const csrfTokenRes = await __skiChrome.scripting.executeScript({ target: { tabId }, func: ApiFetch.getCsrfToken }); const csrfToken = csrfTokenRes[0].result; if (!csrfToken) throw new Error("CSRFトークン取得失敗");
                let processed = 0; const totalOps = toAdd.length + toRemove.length;
                for (let i = 0; i < toAdd.length; i++) { const itemId = toAdd[i]; processed++; updateProgress(`${task.name}: 追加中 (${processed}/${totalOps})`); if (task.type === 'list') { await __skiChrome.scripting.executeScript({ target: { tabId }, func: ApiWrite.addItemToList, args: [task.id, itemId, csrfToken] }); if(!state.serverSnapshot[itemId]) state.serverSnapshot[itemId] = []; if(!state.serverSnapshot[itemId].includes(task.id)) state.serverSnapshot[itemId].push(task.id); } await new Promise(r => setTimeout(r, 1000)); }
                for (let i = 0; i < toRemove.length; i++) { const itemId = toRemove[i]; processed++; updateProgress(`${task.name}: 削除中 (${processed}/${totalOps})`); if (task.type === 'list') { await __skiChrome.scripting.executeScript({ target: { tabId }, func: ApiWrite.removeItemFromList, args: [task.id, itemId, csrfToken] }); if(state.serverSnapshot[itemId]) state.serverSnapshot[itemId] = state.serverSnapshot[itemId].filter(lid => lid !== task.id); } else { await __skiChrome.scripting.executeScript({ target: { tabId }, func: ApiWrite.unlikeItem, args: [itemId, csrfToken] }); delete state.serverSnapshot[itemId]; } await new Promise(r => setTimeout(r, 1000)); }
            }
            await StorageManager.saveAndRender(); alert("反映完了");
        } catch (err) { console.error(err); alert(`エラー: ${err.message}`); } finally { if (workTabId) __skiChrome.tabs.remove(workTabId); btn.disabled = false; btn.textContent = originalText; progressArea.style.display = 'none'; }
    }
};

const ApiWrite = {
    addItemToList: async (listId, itemId, csrfToken) => {
        try { const url = `https://accounts.booth.pm/wish_list_names/${listId}/items.json`; const payload = { item_ids: [parseInt(itemId, 10)] }; const res = await fetch(url, { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); return res.ok; } catch (e) { return false; }
    },
    removeItemFromList: async (listId, itemId, csrfToken) => {
        try { const url = `https://accounts.booth.pm/wish_list_names/${listId}/items.json`; const payload = { item_ids: [parseInt(itemId, 10)] }; const res = await fetch(url, { method: 'DELETE', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); return res.ok; } catch (e) { return false; }
    },
    likeItem: async (itemId, csrfToken) => {
        try { const formData = new FormData(); formData.append('authenticity_token', csrfToken); await fetch(`https://booth.pm/items/${itemId}/wish_list`, { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken }, body: formData }); } catch (e) {}
    },
    unlikeItem: async (itemId, csrfToken) => {
        try { await fetch(`https://booth.pm/items/${itemId}/wish_list`, { method: 'DELETE', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken } }); } catch (e) {}
    }
};

const FullLogic = {
    executeBulkImport: async () => {
        const txt = getVal('bulk-urls');
        const lines = txt.split(/\n/).map(s=>s.trim()).filter(s=>s);
        if(lines.length === 0) return;
        const targetListIds = (state.currentListId === 'all' || state.currentListId === 'uncategorized') ? [] : [state.currentListId];
        const existingMap = new Map(state.items.map(it => [it.id, it]));
        const btn = getEl('exec-bulk-btn'); const origText = btn.textContent; btn.disabled = true;
        const progressArea = getEl('sync-progress-area'); progressArea.style.display = 'block';
        try {
            let successCount = 0;
            for (let i = 0; i < lines.length; i++) {
                const statusText = `${i + 1} / ${lines.length}`;
                btn.textContent = `登録中... (${statusText})`; progressArea.innerHTML = `一括登録中...<br>${statusText} 件目`;
                const url = lines[i]; let id = `man-${Date.now()}-${i}`;
                const match = url.match(/items\/(\d+)/); if(match) id = match[1];
                let existingItem = existingMap.get(id);
                if (existingItem) { if (targetListIds.length > 0 && !existingItem.listIds.includes(targetListIds[0])) existingItem.listIds.push(targetListIds[0]); successCount++; continue; }
                const meta = await ApiFull.fetchItemMetadata(id); let imgUrl = '';
                if (meta && meta.images) {
                    if (Array.isArray(meta.images) && meta.images.length > 0) imgUrl = meta.images[0].original || meta.images[0].resized;
                    else if (meta.images.original) imgUrl = meta.images.original; else if (meta.images.resized) imgUrl = meta.images.resized;
                }
                const newItem = { id: id, title: meta ? meta.name : '手動登録アイテム', url: meta ? meta.url : url, image: imgUrl, price: meta ? String(meta.price) : '', shopName: meta && meta.shop ? meta.shop.name : '', shopUrl: meta && meta.shop ? meta.shop.url : '', listIds: [...targetListIds] };
                state.items.unshift(newItem);
                existingMap.set(id, newItem);
                successCount++; await new Promise(r => setTimeout(r, 500));
            }
            
            Logic.applyAutoMergeRules();

            await StorageManager.saveAndRender(); getEl('bulk-modal').style.display='none'; alert(`${successCount}件を登録しました`);
        } catch(e) { alert("エラー: " + e.message); } finally { btn.disabled = false; btn.textContent = origText; progressArea.style.display = 'none'; }
    }
};

const ApiFull = {
    fetchItemMetadata: async (itemId) => {
        try { const res = await __skiXhrFetch(`https://booth.pm/ja/items/${itemId}.json`); if (!res.ok) return null; return await res.json(); } catch (e) { return null; }
    }
};

// ┌────────────────────────────────────────────────────────────────────────┐
// │  ▼▼▼ Beta版 専用コード ▼▼▼                                             │
// └────────────────────────────────────────────────────────────────────────┘

const BetaLogic = {
    init: () => {
        const searchInput = getEl('search-input');
        if (searchInput) {
            searchInput.disabled = false; searchInput.placeholder = "🔍 キーワード検索..."; searchInput.title = ""; searchInput.style.display = 'block';
            searchInput.addEventListener('input', (e) => { state.searchQuery = e.target.value.trim().toLowerCase(); UIManager.renderItems(); });
        }
        
        const importBtn = getEl('import-public-list-btn');
        if (importBtn) importBtn.style.display = 'block';

        bindClick('settings-btn', () => {
            Guard.require('beta', () => {
                getEl('setting-fast-sync').checked = state.settings.fastSync;
                getEl('setting-auto-sort').checked = state.settings.autoSortSync;
                BetaLogic.renderAutoMergeRules(); 
                getEl('settings-modal').style.display = 'flex';
            });
        });

        bindClick('export-rules-btn', () => { BetaLogic.exportRules(); });
        bindClick('import-rules-btn', () => {
            const fileInput = getEl('import-rules-file');
            if (fileInput) fileInput.click();
        });
        const importFileInput = getEl('import-rules-file');
        if (importFileInput) {
            importFileInput.addEventListener('change', async (e) => {
                const file = e.target.files && e.target.files[0];
                e.target.value = '';
                if (file) await BetaLogic.importRulesFromFile(file);
            });
        }

        bindClick('close-settings-btn', async () => {
            state.settings.fastSync = getEl('setting-fast-sync').checked;
            state.settings.autoSortSync = getEl('setting-auto-sort').checked;
            await StorageManager.save();
            getEl('settings-modal').style.display = 'none';
        });

        bindClick('sync-order-btn', async () => {
            Guard.require('beta', async () => {
                if(!confirm("本家の「すべて」リストの順番を取得し、並び順を同期しますか？\n（アイテム数が多い場合、時間がかかります）")) return;
                await BetaLogic.syncOrderOnly();
            });
        });

        bindClick('open-merge-modal-btn', () => {
            Guard.require('beta', () => { BetaLogic.openMergeModal(); });
        });
        bindClick('cancel-merge-btn', () => { getEl('merge-lists-modal').style.display = 'none'; });
        bindClick('exec-merge-btn', async () => { await BetaLogic.executeMergeLists(); });

        bindClick('import-public-list-btn', () => {
            Guard.require('beta', () => { BetaLogic.openImportModal(); });
        });
        bindClick('cancel-public-import-btn', () => { getEl('public-import-modal').style.display = 'none'; });
        bindClick('exec-public-import-btn', async () => { await BetaLogic.executeImport(); });
        
        // ▼▼▼ ラジオボタン変更時のUI切り替え処理 ▼▼▼
        const modeRadios = __skiQSA('input[name="merge-mode"]');
        modeRadios.forEach(radio => {
            radio.addEventListener('change', (e) => {
                if (e.target.value === 'exclude') {
                    getEl('ui-merge-sync').style.display = 'none';
                    getEl('ui-exclude').style.display = 'block';
                } else {
                    getEl('ui-merge-sync').style.display = 'block';
                    getEl('ui-exclude').style.display = 'none';
                }
            });
        });
    },

    // ▼▼▼ ルールのエクスポート用データ生成 ▼▼▼
    buildRulesExportData: () => {
        const lists = {};
        state.lists.forEach(l => { lists[l.id] = l.name; });
        return {
            type: 'booth-ski-manager-linkage-rules',
            version: 1,
            exportedAt: new Date().toISOString(),
            lists: lists,
            rules: state.settings.autoMergeRules || []
        };
    },

    exportRules: () => {
        const rules = state.settings.autoMergeRules || [];
        if (rules.length === 0) { alert("エクスポートできるルールがありません。"); return; }
        const data = BetaLogic.buildRulesExportData();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'ski-manager-rules.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    // リスト参照の解決 (IDで照合し、一致しなければ書き出し時のリスト名で照合)
    resolveListRef: (rawId, exportedListNames) => {
        if (rawId === null || rawId === undefined) return null;
        const id = String(rawId);
        if (state.lists.some(l => l.id === id)) return id;
        const name = exportedListNames ? exportedListNames[id] : null;
        if (name) {
            const found = state.lists.find(l => l.name === name);
            if (found) return found.id;
        }
        return null;
    },

    // ルールの重複判定キー
    ruleKey: (rule) => {
        if (rule.mode === 'exclude') {
            return ['exclude', rule.sourceId, ...(rule.targetIds || [])].join('|');
        }
        return [rule.mode, ...(rule.sourceIds || []), rule.targetId, rule.isRemoveSource ? 'move' : 'copy'].join('|');
    },

    // 取り込み1件分の検証・正規化 (参照が解決できない場合は null)
    buildImportedRule: (raw, exportedListNames) => {
        if (!raw || typeof raw !== 'object') return null;
        if (raw.mode === 'exclude') {
            const sourceId = BetaLogic.resolveListRef(raw.sourceId, exportedListNames);
            if (!sourceId) return null;
            const targetIds = [];
            (Array.isArray(raw.targetIds) ? raw.targetIds : []).forEach(tid => {
                const resolved = BetaLogic.resolveListRef(tid, exportedListNames);
                if (resolved && resolved !== sourceId && !targetIds.includes(resolved)) targetIds.push(resolved);
            });
            if (targetIds.length === 0) return null;
            return { mode: 'exclude', sourceId: sourceId, targetIds: targetIds };
        }
        if (raw.mode === 'merge' || raw.mode === 'sync') {
            const targetId = BetaLogic.resolveListRef(raw.targetId, exportedListNames);
            if (!targetId) return null;
            const sourceIds = [];
            (Array.isArray(raw.sourceIds) ? raw.sourceIds : []).forEach(sid => {
                const resolved = BetaLogic.resolveListRef(sid, exportedListNames);
                if (resolved && !sourceIds.includes(resolved)) sourceIds.push(resolved);
            });
            if (sourceIds.length === 0) return null;
            return { mode: raw.mode, sourceIds: sourceIds, targetId: targetId, isRemoveSource: !!raw.isRemoveSource };
        }
        return null;
    },

    // 取り込み処理本体 (検証・重複チェック・反映)
    processImportedRules: (parsed, replaceExisting) => {
        const rawRules = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rules) ? parsed.rules : null);
        if (!rawRules) return { error: 'ルールの一覧が見つかりませんでした。' };
        const exportedListNames = (!Array.isArray(parsed) && parsed && parsed.lists && typeof parsed.lists === 'object') ? parsed.lists : {};

        const baseRules = replaceExisting ? [] : [...(state.settings.autoMergeRules || [])];
        const seenKeys = new Set(baseRules.map(r => {
            const sorted = { ...r };
            if (Array.isArray(sorted.sourceIds)) sorted.sourceIds = [...sorted.sourceIds].sort();
            if (Array.isArray(sorted.targetIds)) sorted.targetIds = [...sorted.targetIds].sort();
            return BetaLogic.ruleKey(sorted);
        }));

        let added = 0, duplicates = 0, skipped = 0;
        rawRules.forEach(raw => {
            const built = BetaLogic.buildImportedRule(raw, exportedListNames);
            if (!built) { skipped++; return; }
            const keySource = { ...built };
            if (Array.isArray(keySource.sourceIds)) keySource.sourceIds = [...keySource.sourceIds].sort();
            if (Array.isArray(keySource.targetIds)) keySource.targetIds = [...keySource.targetIds].sort();
            const key = BetaLogic.ruleKey(keySource);
            if (seenKeys.has(key)) { duplicates++; return; }
            seenKeys.add(key);
            built.id = 'rule-' + Date.now() + '-' + added;
            baseRules.push(built);
            added++;
        });

        state.settings.autoMergeRules = baseRules;
        return { added: added, duplicates: duplicates, skipped: skipped, total: rawRules.length };
    },

    importRulesFromFile: async (file) => {
        try {
            const text = await file.text();
            let parsed;
            try { parsed = JSON.parse(text); } catch (e) { alert("JSONとして読み込めませんでした。ファイルを確認してください。"); return; }
            const replaceCb = getEl('import-replace-cb');
            const replaceExisting = !!(replaceCb && replaceCb.checked);
            if (replaceExisting && (state.settings.autoMergeRules || []).length > 0) {
                if (!confirm("既存のルールをすべて削除し、ファイルの内容で置き換えます。よろしいですか？")) return;
            }
            const result = BetaLogic.processImportedRules(parsed, replaceExisting);
            if (result.error) { alert("インポートできませんでした: " + result.error); return; }

            const affected = Logic.applyAutoMergeRules();
            await StorageManager.saveAndRender();
            BetaLogic.renderAutoMergeRules();

            let msg = `インポートが完了しました。\n追加: ${result.added} 件`;
            if (result.duplicates > 0) msg += `\n重複のためスキップ: ${result.duplicates} 件`;
            if (result.skipped > 0) msg += `\nリストが見つからない等のためスキップ: ${result.skipped} 件`;
            if (affected > 0) msg += `\n\n取り込んだルールを適用し、${affected} 件のアイテムが変更されました。`;
            alert(msg);
        } catch (e) {
            console.error(e);
            alert("インポート中にエラーが発生しました: " + e.message);
        }
    },

    // ▼▼▼ ルール一覧の描画ロジック ▼▼▼
    renderAutoMergeRules: () => {
        const ul = getEl('auto-merge-rules-list');
        const noMsg = getEl('no-rules-msg');
        ul.innerHTML = '';
        
        if (!state.settings.autoMergeRules || state.settings.autoMergeRules.length === 0) {
            noMsg.style.display = 'block';
        } else {
            noMsg.style.display = 'none';
            state.settings.autoMergeRules.forEach(rule => {
                const li = document.createElement('li');
                li.className = 'rule-item';
                
                let text = '';
                if (rule.mode === 'exclude') {
                    const sl = state.lists.find(l => l.id === rule.sourceId);
                    const sName = sl ? sl.name : '不明';
                    const tNames = (rule.targetIds || []).map(id => {
                        const tl = state.lists.find(l => l.id === id);
                        return tl ? tl.name : '不明';
                    }).join(', ');
                    text = `[${sName}] にある場合 ➔ [${tNames}] から削除`;
                } else {
                    const sNames = (rule.sourceIds || []).map(id => {
                        const sl = state.lists.find(l => l.id === id);
                        return sl ? sl.name : '不明';
                    }).join(', ');
                    const tl = state.lists.find(l => l.id === rule.targetId);
                    const tName = tl ? tl.name : '不明';
                    const modeLabel = rule.mode === 'sync' ? '同期(連動)' : '統合(追加)';
                    text = `[${sNames}] ➔ [${tName}] (${modeLabel})`;
                }

                li.innerHTML = `<span class="rule-item-text">${text}</span>`;
                
                const delBtn = document.createElement('button');
                delBtn.className = 'delete-rule-btn';
                delBtn.textContent = '削除';
                delBtn.onclick = () => {
                    if(!confirm("このルールを削除しますか？")) return;
                    state.settings.autoMergeRules = state.settings.autoMergeRules.filter(r => r.id !== rule.id);
                    StorageManager.save();
                    li.remove();
                    if (state.settings.autoMergeRules.length === 0) noMsg.style.display = 'block';
                };
                
                li.appendChild(delBtn);
                ul.appendChild(li);
            });
        }
    },

    openMergeModal: () => {
        const sourceContainer = getEl('merge-source-lists');
        const targetSelect = getEl('merge-target-select');
        const excludeSourceSelect = getEl('exclude-source-select');
        const excludeTargetContainer = getEl('exclude-target-lists');
        
        sourceContainer.innerHTML = '';
        targetSelect.innerHTML = '<option value="">リストを選択...</option>';
        excludeSourceSelect.innerHTML = '<option value="">リストを選択...</option>';
        excludeTargetContainer.innerHTML = '';
        
        state.lists.forEach(l => {
            // 統合・同期用UIの生成
            const label1 = document.createElement('label');
            const cb1 = document.createElement('input');
            cb1.type = 'checkbox'; cb1.value = l.id;
            label1.appendChild(cb1); label1.appendChild(document.createTextNode(l.name));
            sourceContainer.appendChild(label1);

            const op1 = document.createElement('option');
            op1.value = l.id; op1.textContent = l.name;
            targetSelect.appendChild(op1);

            // 排他用UIの生成
            const op2 = document.createElement('option');
            op2.value = l.id; op2.textContent = l.name;
            excludeSourceSelect.appendChild(op2);

            const label2 = document.createElement('label');
            const cb2 = document.createElement('input');
            cb2.type = 'checkbox'; cb2.value = l.id;
            label2.appendChild(cb2); label2.appendChild(document.createTextNode(l.name));
            excludeTargetContainer.appendChild(label2);
        });

        getEl('merge-save-rule-cb').checked = false;
        
        // 初期状態を「統合モード」にリセット
        const radios = __skiQSA('input[name="merge-mode"]');
        radios.forEach(r => { if(r.value === 'merge') r.checked = true; });
        getEl('ui-merge-sync').style.display = 'block';
        getEl('ui-exclude').style.display = 'none';
        getEl('merge-remove-source-cb').checked = false;

        getEl('merge-lists-modal').style.display = 'flex';
    },

    // ▼▼▼ 手動実行時のロジック（モード分岐対応） ▼▼▼
    executeMergeLists: async () => {
        const mode = getEl('merge-lists-modal').querySelector('input[name="merge-mode"]:checked').value;
        const isSaveRule = getEl('merge-save-rule-cb').checked;
        
        let sourceIds = [];
        let targetId = null;
        let excludeSourceId = null;
        let excludeTargetIds = [];
        let isRemoveSource = false;

        // 入力値の取得とバリデーション
        if (mode === 'exclude') {
            excludeSourceId = getVal('exclude-source-select');
            excludeTargetIds = Array.from(getEl('exclude-target-lists').querySelectorAll('input:checked')).map(cb => cb.value);
            if (!excludeSourceId) { alert("トリガーリストを選択してください。"); return; }
            if (excludeTargetIds.length === 0) { alert("除外する対象リストを1つ以上選択してください。"); return; }
            if (excludeTargetIds.includes(excludeSourceId)) { alert("トリガーリストと対象リストに同じものが含まれています。"); return; }
        } else {
            sourceIds = Array.from(getEl('merge-source-lists').querySelectorAll('input:checked')).map(cb => cb.value);
            targetId = getVal('merge-target-select');
            isRemoveSource = getEl('merge-remove-source-cb').checked;
            if (sourceIds.length === 0) { alert("連携元のリストを1つ以上選択してください。"); return; }
            if (!targetId) { alert("対象リストを選択してください。"); return; }
            if (sourceIds.includes(targetId) && isRemoveSource) { alert("対象リストが連携元に含まれているため、移動操作はできません。"); return; }
        }

        const btn = getEl('exec-merge-btn');
        const origText = btn.textContent;
        btn.disabled = true; btn.textContent = "処理中...";

        try {
            // ルール保存処理
            if (isSaveRule) {
                if (!state.settings.autoMergeRules) state.settings.autoMergeRules = [];
                const rule = { id: 'rule-' + Date.now(), mode: mode };
                if (mode === 'exclude') {
                    rule.sourceId = excludeSourceId;
                    rule.targetIds = excludeTargetIds;
                } else {
                    rule.sourceIds = sourceIds;
                    rule.targetId = targetId;
                    rule.isRemoveSource = isRemoveSource;
                }
                state.settings.autoMergeRules.push(rule);
                await StorageManager.save();
            }

            // 即時実行の適用処理 (自動ルールと共用のロジック)
            const affectedCount = Logic.applyLinkageRule(
                mode === 'exclude'
                    ? { mode: mode, sourceId: excludeSourceId, targetIds: excludeTargetIds }
                    : { mode: mode, sourceIds: sourceIds, targetId: targetId, isRemoveSource: isRemoveSource }
            );

            if (affectedCount > 0) {
                await StorageManager.saveAndRender();
                getEl('merge-lists-modal').style.display = 'none';
                let msg = `処理を完了しました。（影響を受けたアイテム: ${affectedCount}件）`;
                if (isSaveRule) msg += "\n\n設定を保存しました。今後は同期や追加のたびに自動で適用されます。";
                alert(msg);
            } else {
                if (isSaveRule) {
                    getEl('merge-lists-modal').style.display = 'none';
                    alert("対象アイテムはありませんでしたが、ルールとして保存しました。");
                } else {
                    alert("処理対象となるアイテムが見つかりませんでした。");
                }
            }
        } catch (e) {
            console.error(e); alert("エラーが発生しました: " + e.message);
        } finally {
            btn.disabled = false; btn.textContent = origText;
        }
    },

    syncOrderOnly: async () => {
        const btn = getEl('sync-order-btn'); const origText = btn.textContent;
        const progressArea = getEl('sync-progress-area');
        btn.disabled = true; btn.textContent = "順番同期中..."; progressArea.style.display = 'block';
        const updateProgress = (text) => { progressArea.innerHTML = text; };

        let workTabId = null;
        try {
            updateProgress("準備中...");
            const tab = await __skiChrome.tabs.create({ url: `${APP_CONFIG.URLS.BOOTH_ACCOUNTS}/wish_lists`, active: false });
            workTabId = tab.id; await TabUtils.markAsBusy(workTabId); await new Promise(r => setTimeout(r, 3000));
            
            await BetaLogic.executeOrderSync(workTabId, updateProgress);
            
            await StorageManager.saveAndRender();
            alert("順番の同期が完了しました。\n「登録が新しい順」にすると本家と同じ並びになります。");
        } catch(e) { alert("エラー: " + e.message); } 
        finally { if(workTabId) __skiChrome.tabs.remove(workTabId); btn.disabled = false; btn.textContent = origText; progressArea.style.display = 'none'; }
    },

    executeOrderSync: async (tabId, updateProgress) => {
        let currentPage = 1; let totalPages = 1; const orderedIds = [];
        do {
            updateProgress(`順番同期中...<br>Page ${currentPage} / ${totalPages}`);
            const results = await __skiChrome.scripting.executeScript({ target: { tabId: tabId }, func: ApiFetch.listItems, args: [null, currentPage, false] });
            const response = results[0].result; if (!response || response.error) break;
            
            let rawItems = Array.isArray(response) ? response : (response.items || response.wish_list_name_items || []);
            if (response.pagination) totalPages = parseInt(response.pagination.total_pages, 10) || 1;
            else if (response.total_pages) totalPages = parseInt(response.total_pages, 10) || 1;
            
            if (rawItems.length === 0) break;
            rawItems.forEach(i => orderedIds.push(String(i.id)));
            currentPage++; await new Promise(r => setTimeout(r, 600));
        } while (currentPage <= totalPages);
        
        const orderIndexMap = new Map(orderedIds.map((id, idx) => [id, idx]));
        state.items.sort((a, b) => {
            const idxA = orderIndexMap.has(a.id) ? orderIndexMap.get(a.id) : 9999999;
            const idxB = orderIndexMap.has(b.id) ? orderIndexMap.get(b.id) : 9999999;
            return idxA - idxB;
        });
    },

    openImportModal: () => {
        getEl('public-list-url').value = ''; const select = getEl('import-target-select');
        if (select) { select.innerHTML = '<option value="">未分類</option>'; state.lists.forEach(l => { const op = document.createElement('option'); op.value = l.id; op.textContent = l.name; select.appendChild(op); }); }
        getEl('public-import-modal').style.display = 'flex';
    },
    executeImport: async () => {
        const url = getVal('public-list-url'); const targetListId = getVal('import-target-select'); if(!url) return;
        const btn = getEl('exec-public-import-btn'); const origText = btn.textContent; btn.disabled = true; btn.textContent = "読み込み中...";
        try {
            const res = await __skiXhrFetch(url); if(!res.ok) throw new Error("ページの取得に失敗しました");
            const text = await res.text(); const parser = new DOMParser(); const doc = parser.parseFromString(text, 'text/html');
            const cards = doc.querySelectorAll('li.l-card-item, .item-card, .market-item-card');
            let count = 0; const newItems = [];
            const existingIds = new Set(state.items.map(i => i.id));
            cards.forEach(card => {
                try {
                    let id = card.dataset.productId; let link = card.querySelector('a'); let href = link ? link.getAttribute('href') : '';
                    if (!id && href) { const match = href.match(/\/items\/(\d+)/); if(match) id = match[1]; }
                    if(!id) return; if (existingIds.has(id)) return; existingIds.add(id);
                    const titleEl = card.querySelector('.item-card__title, .market-item-card__title, h2, h3, .nav-block__link'); const title = titleEl ? titleEl.textContent.trim() : 'No Title';
                    const priceEl = card.querySelector('.price, .item-card__price'); const price = priceEl ? priceEl.textContent.trim() : '';
                    const imgEl = card.querySelector('.item-card__thumbnail-image, img'); const image = imgEl ? (imgEl.getAttribute('data-original') || imgEl.src) : '';
                    const shopEl = card.querySelector('.item-card__shop-name, .market-item-card__shop-name, .user-avatar'); const shopName = shopEl ? shopEl.textContent.trim() : '';
                    const shopLink = shopEl ? shopEl.closest('a') : null; const shopUrl = shopLink ? shopLink.href : '';
                    newItems.push({ id: id, title: title, price: price, image: image, url: `https://booth.pm/items/${id}`, shopName: shopName, shopUrl: shopUrl, listIds: targetListId ? [targetListId] : [] });
                    count++;
                } catch(e) { console.error(e); }
            });
            if (count > 0) {
                state.items = [...newItems, ...state.items]; 
                Logic.applyAutoMergeRules(); 
                await StorageManager.saveAndRender(); 
                getEl('public-import-modal').style.display='none';
                const targetName = targetListId ? state.lists.find(l => l.id === targetListId)?.name : "未分類";
                alert(`${count}件のアイテムを取り込みました！\n「${targetName}」リストを確認してください。`);
            } else { alert("アイテムが見つかりませんでした。\nURLが正しいか、または公開リストか確認してください。"); }
        } catch(err) { alert("エラー: " + err.message); } finally { btn.disabled = false; btn.textContent = origText; }
    }
};

// ============================================================================
// Userscript bootstrap (userscript build only - not part of the extension)
// Adds the floating open button and hosts the manager UI inside a fullscreen
// overlay on the BOOTH page. The manager's own init (rewritten from its
// DOMContentLoaded handler) runs lazily on first open.
// __SKI_CSS / __SKI_HTML constants are emitted by build-userscript.js.
// ============================================================================
(function __skiBootstrap() {
    let overlay = null;
    let initialized = false;

    function ensureOverlay() {
        if (overlay) return overlay;
        overlay = document.createElement('div');
        overlay.id = __SKI_OVERLAY_ID;
        overlay.style.display = 'none';

        const style = document.createElement('style');
        style.textContent = __SKI_CSS;
        overlay.appendChild(style);

        const busy = document.createElement('div');
        busy.id = 'ski-manager-busy';
        busy.style.display = 'none';
        busy.innerHTML = '<span>処理中です… 完了するまでこのページを閉じないでください。</span>';
        overlay.appendChild(busy);

        const closeBtn = document.createElement('button');
        closeBtn.id = 'ski-manager-close-btn';
        closeBtn.type = 'button';
        closeBtn.textContent = '✕ 閉じる';
        closeBtn.addEventListener('click', closeManager);
        overlay.appendChild(closeBtn);

        const ui = document.createElement('div');
        ui.className = 'ski-manager-ui';
        ui.innerHTML = __SKI_HTML;
        overlay.appendChild(ui);

        document.body.appendChild(overlay);
        return overlay;
    }

    function openManager() {
        ensureOverlay();
        overlay.style.display = 'block';
        document.body.style.overflow = 'hidden';
        if (!initialized) {
            initialized = true;
            if (typeof window.__skiManagerInit === 'function') {
                window.__skiManagerInit();
            }
        }
    }

    function closeManager() {
        if (overlay) overlay.style.display = 'none';
        document.body.style.overflow = '';
    }

    const openBtn = document.createElement('button');
    openBtn.id = 'ski-manager-open-btn';
    openBtn.type = 'button';
    openBtn.textContent = 'スキマネを開く';
    openBtn.setAttribute('style', 'position:fixed;right:16px;bottom:16px;z-index:2147483000;background:#fc4d50;color:#fff;border:none;border-radius:24px;padding:12px 20px;font-size:14px;font-weight:bold;box-shadow:0 4px 12px rgba(0,0,0,0.3);cursor:pointer;');
    openBtn.addEventListener('click', openManager);
    document.body.appendChild(openBtn);
})();

})();
