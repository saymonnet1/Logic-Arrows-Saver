// content.js — внедряем наш скрипт на страницу игры

const script = document.createElement('script');
script.src = chrome.runtime.getURL('inject.js');
script.onload = function() {
    this.remove(); // удаляем после выполнения
};
(document.head || document.documentElement).appendChild(script);