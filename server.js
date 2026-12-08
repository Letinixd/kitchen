const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const BHX_SEARCH_TERMS = {
  "Pork belly (Ba rọi)": "ba rọi heo 300g",
  "Lean pork (Thịt nạc)": "thịt nạc heo 300g",
  "Ground pork (Thịt bằm)": "thịt heo xay 200g",
  "Pork ribs (Sườn non)": "sườn non heo 400g",
  "Pork chops (Sườn cốt lết)": "cốt lết heo 400g",
  "Beef slices (Thịt bò)": "thịt bò 250g",
  "Chicken breast (Ức gà)": "ức gà phi lê 500g",
  "Chicken thigh (Má đùi gà)": "má đùi gà 400g",
  "Chicken wings (Cánh gà)": "cánh gà 400g",
  "Chicken eggs (Trứng gà)": "trứng gà 10 quả",
  "Quail eggs (Trứng cút)": "trứng cút",
  "Firm tofu (Đậu hũ trắng)": "đậu hũ trắng 300g",
  "Tilapia / Fish (Cá diêu hồng)": "cá diêu hồng 500g",
  "Basa fillet (Cá basa)": "cá basa 500g",
  "Shrimp (Tôm tươi)": "tôm thẻ 200g",
  "Bok choy (Cải thìa)": "cải thìa 300g",
  "Mustard greens (Cải bẹ xanh)": "cải bẹ xanh 400g",
  "Water spinach (Rau muống)": "rau muống 400g",
  "White cabbage (Bắp cải)": "bắp cải trắng 500g",
  "Broccoli (Bông cải xanh)": "bông cải xanh 500g",
  "Green beans (Đậu cô ve)": "đậu cô ve 300g",
  "Chayote (Su su)": "su su 500g",
  "Tomatoes (Cà chua)": "cà chua 300g",
  "Carrot (Cà rốt)": "cà rốt 250g",
  "Onion (Hành tây)": "hành tây 300g",
  "Pumpkin (Bí đỏ)": "bí đỏ 500g",
  "Winter melon (Bí đao)": "bí đao 500g",
  "Shiitake mushrooms (Nấm đông cô)": "nấm đông cô 150g",
  "Lemongrass (Sả cây)": "sả cây 200g",
  "Fresh ginger (Gừng)": "gừng tươi 100g",
  "Garlic (Tỏi)": "tỏi 150g",
  "Purple shallots (Hành tím)": "hành tím 150g",
  "Scallions (Hành lá)": "hành lá 100g"
};

let priceCache = {
  lastChecked: null,
  prices: {},
  units: {},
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

function parseBhxHtmlPriceAndUnit(html) {
  let detectedPrice = null;
  let method = null;

  // 1. Embedded hydration JSON price keys
  const jsonPatterns = [
    /"(?:finalPrice|salePrice|promotionPrice|specialPrice|productPrice|price)"\s*:\s*"?(\d{4,6})"?/gi,
    /\\"price\\"\s*:\s*(\d{4,6})/gi
  ];

  for (const regex of jsonPatterns) {
    let match;
    while ((match = regex.exec(html)) !== null) {
      const val = Number(match[1]);
      if (isValidVndPrice(val)) {
        detectedPrice = val;
        method = 'embedded-json';
        break;
      }
    }
    if (detectedPrice) break;
  }

  // 2. HTML data-price attributes
  if (!detectedPrice) {
    const attrRegex = /data-(?:final-price|price|product-price)=["'](\d{4,6})["']/gi;
    let attrMatch;
    while ((attrMatch = attrRegex.exec(html)) !== null) {
      const val = Number(attrMatch[1]);
      if (isValidVndPrice(val)) {
        detectedPrice = val;
        method = 'data-attr';
        break;
      }
    }
  }

  // 3. Product card price tags (excluding strikethrough old prices)
  const cleanedHtml = html.replace(/<(?:del|s|strike)\b[^>]*>[\s\S]*?<\/(?:del|s|strike)>/gi, '');
  if (!detectedPrice) {
    const tagRegex = /class=["'][^"']*(?:price|product-price|box-price)[^"']*["'][^>]*>[^<]{0,25}?(\d{1,3}(?:\.\d{3})+)\s*(?:₫|đ)/gi;
    let tagMatch;
    while ((tagMatch = tagRegex.exec(cleanedHtml)) !== null) {
      const val = Number(tagMatch[1].replace(/\./g, ''));
      if (isValidVndPrice(val)) {
        detectedPrice = val;
        method = 'price-tag';
        break;
      }
    }
  }

  // 4. Plain VND string fallback
  if (!detectedPrice) {
    const plainMatch = cleanedHtml.match(/(\d{1,3}(?:\.\d{3})+)\s*(?:₫|đ)/);
    if (plainMatch) {
      const val = Number(plainMatch[1].replace(/\./g, ''));
      if (isValidVndPrice(val)) {
        detectedPrice = val;
        method = 'plain-vnd';
      }
    }
  }

  if (!detectedPrice) return null;

  // Attempt to extract pack weight/unit (e.g., 300g, 500g, 1kg, 10 quả) from product title/card
  let detectedUnit = null;
  const unitMatch = cleanedHtml.match(/(?:khay|túi|gói|hộp|trái|quả|bó)?\s*(\d+(?:[.,]\d+)?\s*(?:g|gr|gram|kg|quả|trái|hộp))/i);
  if (unitMatch) {
    detectedUnit = unitMatch[1].replace(/\s+/g, '').replace(/gr|gram/i, 'g').toLowerCase();
  }

  return { price: detectedPrice, unit: detectedUnit, method };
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
    const parsed = parseBhxHtmlPriceAndUnit(html);

    if (parsed) {
      return { price: parsed.price, unit: parsed.unit, method: parsed.method, url: searchUrl };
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
      if (result.unit) priceCache.units[item] = result.unit;
      priceCache.sources[item] = result.url;
      matchedLive.push(`${item} (${result.price}đ${result.unit ? '/' + result.unit : ''} via ${result.method})`);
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
