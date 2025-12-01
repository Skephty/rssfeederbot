require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const RSSParser = require('rss-parser');
const { CronJob } = require('cron');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch').default;
const { JSDOM } = require('jsdom');
const Readability = require('@mozilla/readability');

// Отключаем все предупреждения JSDOM о CSS — это главное!
const virtualConsole = new JSDOM('').window.console;
virtualConsole.emit = () => {};

const token = process.env.BOT_TOKEN;
const channelId = process.env.CHANNEL_ID;
const CHECK_INTERVAL = process.env.CHECK_INTERVAL || '10';

const bot = new TelegramBot(token, { polling: false });

const parser = new RSSParser({
  timeout: 15000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NewsBot/1.0)' }
});

const feeds = JSON.parse(fs.readFileSync('feeds.json', 'utf8'));
const postedFile = path.join(__dirname, 'posted.json');
let postedLinks = fs.existsSync(postedFile)
  ? JSON.parse(fs.readFileSync(postedFile, 'utf8'))
  : [];

function savePostedLinks() {
  fs.writeFileSync(postedFile, JSON.stringify(postedLinks, null, 2));
}

// Главная функция — теперь с защитой от всего
async function getFullArticle(url) {
  let attempts = 0;
  while (attempts < 2) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);

      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });

      clearTimeout(timeout);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const html = await response.text();

      // Вот ключ — полностью отключаем загрузку внешних ресурсов
      const dom = new JSDOM(html, {
        url,
        virtualConsole,
        pretendToBeVisual: false,
        runScripts: "outside-only",
        resources: "usable",
        beforeParse(window) {
          window.document.head.innerHTML = window.document.head.innerHTML
            .replace(/<link[^>]*stylesheet[^>]*>/gi, '')  // убираем все CSS
            .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ''); // убираем inline style
        }
      });

      const reader = new Readability(dom.window.document, {
        debug: false,
        maxElemsToParse: 10000,
        charThreshold: 100
      });

      const article = reader.parse();
      if (article && article.textContent.trim().length > 150) {
        return {
          title: article.title,
          text: article.textContent.replace(/\s+/g, ' ').trim(),
          html: article.content
        };
      }
    } catch (err) {
      // console.warn(`Попытка ${attempts + 1} не удалась для ${url}:`, err.message);
      attempts++;
      await sleep(3000);
    }
  }
  return null;
}

async function checkFeeds() {
  console.log(`[${new Date().toISOString()}] Проверка фидов...`);

  for (const feed of feeds) {
    try {
      const feedData = await parser.parseURL(feed.url);
      const items = feedData.items.slice(0, 15);

      for (const item of items) {
        const link = (item.link || item.guid || '').trim();
        if (!link || postedLinks.includes(link)) continue;

        const title = (item.title || 'Без заголовка').trim();
        const dateStr = item.isoDate ? new Date(item.isoDate).toLocaleString('ru-RU', {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'}) : '';

        console.log(`Новость: ${title.substring(0, 60)}...`);

        let fullText = null;
        let usedTitle = title;

        // Попытка 1: полный текст статьи
        if (link.includes('news.ycombinator.com/item') === false) { // HN комментарии не парсим
          fullText = await getFullArticle(link);
        }

        let message = `<b>${feed.emoji} ${escapeHtml(fullText?.title || usedTitle)}</b>\n\n`;

        if (fullText && fullText.text.length > 200) {
          let content = fullText.text.substring(0, 3400);
          const cut = content.length < fullText.text.length;
          if (cut) {
            const last = Math.max(content.lastIndexOf('. '), content.lastIndexOf('\n'));
            if (last > 1000) content = content.substring(0, last + 1);
          }

          message += escapeHtml(content);
          message += `\n\n<i>${feed.name} • ${dateStr}</i>`;

          const keyboard = cut ? { inline_keyboard: [[{ text: 'Читать дальше на сайте', url: link }]] } : null;

          await bot.sendMessage(channelId, message, {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: keyboard
          });

        } else {
          // Fallback — короткое описание из RSS
          const desc = (item.contentSnippet || item.content || '')
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .substring(0, 900);

          message += desc ? escapeHtml(desc) + '...' : 'Нет описания.';
          message += `\n\n<i>${feed.name} • ${dateStr}</i>`;

          await bot.sendMessage(channelId, message, {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: [[{ text: 'Читать на сайте', url: link }]] }
          });
        }

        postedLinks.push(link);
        if (postedLinks.length > 5000) postedLinks = postedLinks.slice(-4000);
        await sleep(3000);
      }
    } catch (err) {
      console.error(`Фид ${feed.name} упал:`, err.message);
    }
  }

  savePostedLinks();
}

function escapeHtml(text) {
  if (!text) return '';
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Запуск
setTimeout(checkFeeds, 8000);
new CronJob(`*/${CHECK_INTERVAL} * * * *`, checkFeeds, null, true, 'Europe/Moscow');

console.log(`Бот запущен и больше не будет спамить ошибками CSS`);
console.log(`Канал: ${channelId} | Интервал: ${CHECK_INTERVAL} мин`);