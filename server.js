const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const BHX_SEARCH_TERMS = {
  "Pork belly (Ba rọi)": "ba rọi heo",
  "Lean pork (Thịt nạc)": "thịt nạc heo",
  "Ground pork (Thịt bằm)": "thịt heo xay",
  "Pork ribs (Sườn non)": "sườn non heo",
  "Pork chops (Sườn cốt lết)": "cốt lết heo",
  "Beef slices (Thịt bò)": "thịt bò",
  "Chicken breast (Ức gà)": "ức gà phi lê",
  "Chicken thigh (Má đùi gà)": "má đùi gà",
  "Chicken wings (Cánh gà)": "cánh gà",
  "Chicken eggs (Trứng gà)": "trứng gà 10 quả",
  "Quail eggs (Trứng cút)": "trứng cút",
  "Firm tofu (Đậu hũ trắng)": "đậu hũ trắng",
  "Tilapia / Fish (Cá diêu hồng)": "cá diêu hồng",
  "Basa fillet (Cá basa)": "cá basa",
  "Shrimp (Tôm tươi)": "tôm thẻ",
  "Bok choy (Cải thìa)": "cải thìa",
  "Mustard greens (Cải bẹ xanh)": "cải bẹ xanh",
  "Water spinach (Rau muống)": "rau muống",
  "White cabbage (Bắp cải)": "bắp cải trắng",
  "Broccoli (Bông cải xanh)": "bông cải xanh",
  "Green beans (Đậu cô ve)": "đậu cô ve",
  "Chayote (Su su)": "su su",
  "Tomatoes (Cà chua)": "cà chua",
  "Carrot (Cà rốt)": "cà rốt",
  "Onion (Hành tây)": "hành tây",
  "Pumpkin (Bí đỏ)": "bí đỏ",
  "Winter melon (Bí đao)": "bí đao",
  "Shiitake mushrooms (Nấm đông cô)": "nấm đông cô",
  "Lemongrass (Sả cây)": "sả cây",
  "Fresh ginger (Gừng)": "gừng tươi",
  "Garlic (Tỏi)": "tỏi",
  "Purple shallots (Hành tím)": "hành tím",
  "Scallions (Hành lá)": "hành lá"
};

let priceCache = {
  lastChecked: null,
  prices: {},
  sources: {},
  matchedLive: [],
  fallbackItems: []
};

function extractSearchTerm(itemName) {
  if (BHX_SEARCH_TERMS[itemName]) return BHX_SEARCH_TERMS[itemName];
  const match = itemName.match(/\(([^)]+)\)/);
  return (match ? match[1] : itemName).trim().toLowerCase();
}

function isValidVndPrice(val) {
  return Number.isFinite(val) && val >= 3000 && val <= 500000;
}

function parseBhxHtmlPrice(html) {
  // 1. Embedded Next.js / Nuxt / Hydration JSON price keys (prefers promo/final price first)
  const jsonPatterns = [
    /"(?:finalPrice|salePrice|promotionPrice|specialPrice|productPrice|price)"\s*:\s*"?(\d{4,6})"?/gi,
    /\\"price\\"\s*:\s*(\d{4,6})/gi
  ];

  for (const regex of jsonPatterns) {
    let match;
    while ((match = regex.exec(html)) !== null) {
      const val = Number(match[1]);
      if (isValidVndPrice(val)) {
        return { price: val, method: 'embedded-json' };
      }
    }
  }

  // 2. HTML data-price / data-final-price attributes on product cards
  const attrRegex = /data-(?:final-price|price|product-price)=["'](\d{4,6})["']/gi;
  let attrMatch;
  while ((attrMatch = attrRegex.exec(html)) !== null) {
    const val = Number(attrMatch[1]);
    if (isValidVndPrice(val)) {
      return { price: val, method: 'data-attr' };
    }
  }

  // 3. Visible product card price tags (excluding <del>/<s> strikethrough old prices)
  const cleanedHtml = html.replace(/<(?:del|s|strike)\b[^>]*>[\s\S]*?<\/(?:del|s|strike)>/gi, '');
  const tagRegex = /class=["'][^"']*(?:price|product-price|box-price)[^"']*["'][^>]*>[^<]{0,25}?(\d{1,3}(?:\.\d{3})+)\s*(?:₫|đ)/gi;
  let tagMatch;
  while ((tagMatch = tagRegex.exec(cleanedHtml)) !== null) {
    const val = Number(tagMatch[1].replace(/\./g, ''));
    if (isValidVndPrice(val)) {
      return { price: val, method: 'price-tag' };
    }
  }

  // 4. Fallback plain VND currency pattern
  const plainMatch = cleanedHtml.match(/(\d{1,3}(?:\.\d{3})+)\s*(?:₫|đ)/);
  if (plainMatch) {
    const val = Number(plainMatch[1].replace(/\./g, ''));
    if (isValidVndPrice(val)) {
      return { price: val, method: 'plain-vnd' };
    }
  }

  return null;
}

async function fetchSingleBhxPrice(itemName) {
  const query = extractSearchTerm(itemName);
  const searchUrl = `https://www.bachhoaxanh.com/tim-kiem?key=${encodeURIComponent(query)}`;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const res = await fetch(searchUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
        'Cache-Control': 'no-cache'
      }
    });
    clearTimeout(timeout);

    if (!res.ok) return null;
    const html = await res.text();
    const parsed = parseBhxHtmlPrice(html);

    if (parsed) {
      return { price: parsed.price, method: parsed.method, url: searchUrl };
    }
  } catch (err) {
    console.warn(`[BHX] Fetch skipped for "${itemName}": ${err.message}`);
  }
  return null;
}

async function runDailyPriceCheck(itemsToCheck = Object.keys(BHX_SEARCH_TERMS), force = false) {
  const now = Date.now();
  const isFresh = priceCache.lastChecked && (now - priceCache.lastChecked < ONE_DAY_MS);
  if (!force && isFresh && Object.keys(priceCache.prices).length > 0) {
    return priceCache;
  }

  const uniqueItems = Array.from(new Set(itemsToCheck)).slice(0, 35);
  const matchedLive = [];
  const fallbackItems = [];

  for (const item of uniqueItems) {
    const result = await fetchSingleBhxPrice(item);
    if (result) {
      priceCache.prices[item] = result.price;
      priceCache.sources[item] = result.url;
      matchedLive.push(`${item} (${result.price}đ via ${result.method})`);
    } else {
      fallbackItems.push(item);
    }
    await new Promise(r => setTimeout(r, 220));
  }

  priceCache.lastChecked = Date.now();
  priceCache.matchedLive = matchedLive;
  priceCache.fallbackItems = fallbackItems;

  console.log(`[BHX Sync] Live matched: ${matchedLive.length}/${uniqueItems.length} | Fallback: ${fallbackItems.length}`);
  return priceCache;
}

setInterval(() => {
  runDailyPriceCheck(Object.keys(BHX_SEARCH_TERMS), true).catch(console.error);
}, ONE_DAY_MS);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);

  if (parsedUrl.pathname === '/api/bhx-prices') {
    const force = parsedUrl.searchParams.get('force') === '1';
    const rawItems = parsedUrl.searchParams.get('items');
    const items = rawItems ? rawItems.split('|').filter(Boolean) : Object.keys(BHX_SEARCH_TERMS);

    const data = await runDailyPriceCheck(items, force);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
    return;
  }

  if (parsedUrl.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  let filePath = parsedUrl.pathname === '/' ? '/index.html' : parsedUrl.pathname;
  const safePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, '');
  const fullPath = path.join(__dirname, safePath);

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log(`Our Kitchen server running on port ${PORT}`);
});
