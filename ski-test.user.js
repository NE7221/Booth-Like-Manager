// ==UserScript==
// @name         スキマネ動作テスト (確認用)
// @namespace    https://github.com/NE7221/Booth-Like-Manager
// @version      1.0.0
// @description  ユーザースクリプトがBOOTHのページで実行されるか確認するための最小テスト。赤い帯が出れば実行環境は正常。
// @author       NE
// @match        https://accounts.booth.pm/*
// @match        https://booth.pm/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==
(function () {
    'use strict';
    var bar = document.createElement('div');
    bar.textContent = 'スキマネ動作テスト：スクリプトは実行されています ✓';
    bar.setAttribute('style', 'position:fixed;top:0;left:0;width:100%;background:#c00;color:#fff;font-size:16px;font-weight:bold;text-align:center;padding:14px 8px;z-index:2147483647;');
    document.body.appendChild(bar);
})();
