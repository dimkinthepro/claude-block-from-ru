// ==UserScript==
// @name         claude-code RU
// @namespace    https://claude.ai/
// @version      1.1
// @description  Блокирует запросы на вкладке claude.ai если текущий IP из РФ
// @match        *://claude.ai/*
// @match        *://*.claude.ai/*
// @match        *://claude.com/*
// @match        *://*.claude.com/*
// @match        *://anthropic.com/*
// @match        *://*.anthropic.com/*
// @match        *://claudeusercontent.com/*
// @match        *://*.claudeusercontent.com/*
// @match        *://claude.site/*
// @match        *://*.claude.site/*
// @match        *://clau.de/*
// @match        *://*.clau.de/*
// @match        *://claudemcpcontent.com/*
// @match        *://*.claudemcpcontent.com/*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      api.ipify.org
// @connect      api.country.is
// @connect      ipwho.is
// @connect      ipinfo.io
// ==/UserScript==

(function () {
    'use strict';

    // ───────────── Настройки ─────────────
    const BLOCKED_COUNTRIES = ['RU'];
    const TIMEOUT_MS  = 5_000;   // таймаут одного сервиса
    const FAIL_CLOSED = true;    // не удалось определить IP или страну → блокировать
    const DEBUG       = true;    // логи в консоль
    const PASS_KEY    = '__claudeRuGuardPass';
    const PASS_TTL_MS = 10_000;  // пропуск действует только на перезагрузку сразу после проверки

    // Сервисы для определения текущего IP (быстрые, без геолокации)
    const IP_PROVIDERS = [
        { url: 'https://api.ipify.org/?format=json', pick: j => j.ip },
        { url: 'https://api.country.is/',            pick: j => j.ip },
    ];

    // Геосервисы по очереди: если первый не ответил, пробуем следующий
    const GEO_PROVIDERS = [
        { url: ip => `https://api.country.is/${ip}`, pick: j => j.country },
        { url: ip => `https://ipwho.is/${ip}`,       pick: j => (j.success === false ? null : j.country_code) },
        { url: ip => `https://ipinfo.io/${ip}/json`, pick: j => j.country },
    ];
    // ─────────────────────────────────────

    const W = unsafeWindow;
    const log = (...a) => DEBUG && console.log('%c[Claude RU-IP guard]', 'color:#c00;font-weight:bold', ...a);

    const IP_RE = /^[0-9A-Fa-f:.]{3,45}$/;
    const COUNTRY_RE = /^[A-Za-z]{2}$/;

    const countryByIp = new Map(); // кэш «IP → страна», живёт до перезагрузки страницы
    let state = { ip: null, country: null, ok: false }; // до первой проверки всё заблокировано
    let pending = null;

    // Проверка идёт через GM_xmlhttpRequest: её не перехватывает сам скрипт и не режут CSP/CORS страницы
    function gmGetJson(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                timeout: TIMEOUT_MS,
                anonymous: true,
                nocache: true, // не брать ответ из HTTP-кэша браузера
                headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
                onload: r => { try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(e); } },
                onerror: reject,
                ontimeout: () => reject(new Error('timeout')),
            });
        });
    }

    async function detectIp() {
        for (const p of IP_PROVIDERS) {
            try {
                const ip = p.pick(await gmGetJson(p.url));
                if (typeof ip === 'string' && IP_RE.test(ip)) return ip;
            } catch (_) {
                log('сервис IP не ответил:', p.url);
            }
        }
        return null;
    }

    async function detectCountry(ip) {
        for (const p of GEO_PROVIDERS) {
            const url = p.url(encodeURIComponent(ip));
            try {
                const c = p.pick(await gmGetJson(url));
                if (typeof c === 'string' && COUNTRY_RE.test(c)) return c.toUpperCase();
            } catch (_) {
                log('геосервис не ответил:', url);
            }
        }
        return null;
    }

    async function resolveCountry(ip) {
        if (countryByIp.has(ip)) return countryByIp.get(ip);
        const country = await detectCountry(ip);
        if (country) countryByIp.set(ip, country); // неудачные определения не кэшируем
        return country;
    }

    // Проверка перед каждым запросом: всегда узнаём текущий IP, страну берём из кэша.
    // Одновременные запросы делят одну проверку.
    function check() {
        if (pending) return pending;
        pending = (async () => {
            const ip = await detectIp();
            const country = ip ? await resolveCountry(ip) : null;
            const ok = country ? !BLOCKED_COUNTRIES.includes(country) : !FAIL_CLOSED;
            if (ok !== state.ok || country !== state.country || ip !== state.ip) {
                log(`IP: ${ip ?? 'не определён'}, страна: ${country ?? 'не определена'} → запросы ${ok ? 'РАЗРЕШЕНЫ' : 'БЛОКИРУЮТСЯ'}`);
            }
            state = { ip, country, ok };
            return ok;
        })().finally(() => { pending = null; });
        return pending;
    }

    // Синхронный ответ для API, которые не умеют ждать (WebSocket, sync XHR, sendBeacon):
    // используем последний известный результат и запускаем новую проверку
    function okNow() {
        check();
        return state.ok;
    }

    const blockedError = url =>
        new TypeError(`[Claude RU-IP guard] запрос заблокирован (IP из РФ): ${url}`);

    // ───────────── fetch ─────────────
    const origFetch = W.fetch;
    if (origFetch) {
        W.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || String(input);
            return check().then(ok => {
                if (!ok) { log('fetch заблокирован:', url); throw blockedError(url); }
                return origFetch.call(W, input, init);
            });
        };
    }

    // ───────────── XMLHttpRequest ─────────────
    const XHRProto = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
    if (XHRProto) {
        const origOpen = XHRProto.open;
        const origSend = XHRProto.send;

        XHRProto.open = function (method, url, async) {
            this.__ruGuard = { url: String(url), async: arguments.length < 3 || async !== false };
            return origOpen.apply(this, arguments);
        };

        XHRProto.send = function (body) {
            const info = this.__ruGuard || { url: '?', async: true };

            if (!info.async) { // синхронный XHR ждать не может
                if (okNow()) return origSend.call(this, body);
                log('sync XHR заблокирован:', info.url);
                throw new W.DOMException('[Claude RU-IP guard] blocked', 'NetworkError');
            }

            check().then(ok => {
                if (ok) {
                    try { origSend.call(this, body); } catch (e) { log('XHR send error:', e); }
                    return;
                }
                log('XHR заблокирован:', info.url);
                this.dispatchEvent(new W.ProgressEvent('error'));
                this.dispatchEvent(new W.ProgressEvent('loadend'));
            });
        };
    }

    // ───────────── WebSocket / EventSource ─────────────
    function guardConstructor(name) {
        const Orig = W[name];
        if (!Orig) return;
        W[name] = new Proxy(Orig, {
            construct(target, args) {
                if (!okNow()) {
                    log(`${name} заблокирован:`, args[0]);
                    throw new W.DOMException(`[Claude RU-IP guard] ${name} blocked`, 'SecurityError');
                }
                return Reflect.construct(target, args);
            },
        });
    }
    guardConstructor('WebSocket');
    guardConstructor('EventSource');

    // ───────────── navigator.sendBeacon ─────────────
    const nav = W.navigator;
    const origBeacon = nav && nav.sendBeacon;
    if (origBeacon) {
        nav.sendBeacon = function (url, data) {
            if (!okNow()) { log('sendBeacon заблокирован:', url); return false; }
            return origBeacon.call(nav, url, data);
        };
    }

    // ───────────── Остановка страницы до проверки ─────────────
    function showStatus(text) {
        const doc = W.document;
        const root = doc.createElement('html');
        const body = doc.createElement('body');
        body.textContent = `[Claude RU-IP guard] ${text}`;
        root.appendChild(body);
        // Chrome не даёт заменить корень через replaceChildren, поэтому удаляем старый и вставляем новый
        if (doc.documentElement) doc.documentElement.remove();
        doc.appendChild(root);
    }

    // Одноразовый пропуск, который ставится после успешной проверки перед перезагрузкой
    function consumePass() {
        const issuedAt = Number(W.sessionStorage.getItem(PASS_KEY));
        W.sessionStorage.removeItem(PASS_KEY);
        return issuedAt > 0 && Date.now() - issuedAt < PASS_TTL_MS;
    }

    function reloadWithPass() {
        try {
            W.sessionStorage.setItem(PASS_KEY, String(Date.now()));
        } catch (e) {
            log('не удалось сохранить пропуск, страница не будет перезагружена:', e);
            showStatus('не удалось сохранить результат проверки');
            return;
        }
        W.location.reload();
    }

    function gatePage() {
        let hasPass;
        try {
            hasPass = consumePass();
        } catch (e) {
            log('sessionStorage недоступен, страница загружается только с перехватом запросов:', e);
            check();
            return;
        }

        if (hasPass) {
            check(); // сразу при загрузке, чтобы у синхронных API был актуальный результат
            return;
        }

        W.stop(); // прерываем загрузку документа и его ресурсов до проверки IP
        showStatus('проверка IP…');
        check().then(ok => {
            if (ok) { reloadWithPass(); return; }
            showStatus(`загрузка заблокирована (страна: ${state.country ?? 'не определена'})`);
        });
    }

    gatePage();

    GM_registerMenuCommand('Проверить IP сейчас', () =>
        check().then(ok =>
            alert(`Claude RU-IP guard\nСтрана: ${state.country ?? 'не определена'}\nЗапросы: ${ok ? 'разрешены' : 'блокируются'}`)
        )
    );
})();
