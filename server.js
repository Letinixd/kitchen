const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Map bilingual app ingredient names to Bách Hóa Xanh search keywords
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
  sources: {}
};

function extractSearchTerm(itemName) {
  if (BHX_SEARCH_TERMS[itemName]) return BHX_SEARCH_TERMS[itemName];
  // Extract Vietnamese text inside parentheses if available, e.g., "Chicken (Gà)" -> "gà"
  const match = itemName.match(/\(([^)]+)\)/);
  return (match ? match[1] : itemName).trim().toLowerCase();
}

async function fetchSingleBhxPrice(itemName) {
  const query = extractSearchTerm(itemName);
  const searchUrl = `https://www.bachhoaxanh.com/tim-kiem?key=${encodeURIComponent(query)}`;

  try {
    const res = await fetch(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8'
      }
    });
    if (!res.ok) return null;
    const html = await res.text();

    // Match JSON-LD / embedded price fields or formatted VND strings (e.g., "45.300₫" or "price":45300)
    const jsonPriceMatch = html.match(/"price"\s*:\s*"?(\d{4,6})"?/i);
    if (jsonPriceMatch) {
      const val = Number(jsonPriceMatch[1]);
      if (val >= 3000 && val <= 500000) return { price: val, url: searchUrl };
    }

    const vndTextMatch = html.match(/(\d{1,3}(?:\.\d{3})+)\s*(?:₫|đ)/);
    if (vndTextMatch) {
      const val = Number(vndTextMatch[1].replace(/\./g, ''));
      if (val >= 3000 && val <= 500000) return { price: val, url: searchUrl };
    }
  } catch (err) {
    console.error(`BHX fetch failed for ${itemName}:`, err.message);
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
  for (const item of uniqueItems) {
    const result = await fetchSingleBhxPrice(item);
    if (result) {
      priceCache.prices[item] = result.price;
      priceCache.sources[item] = result.url;
    }
    // Brief polite delay between requests
    await new Promise(r => setTimeout(r, 250));
  }

  priceCache.lastChecked = Date.now();
  return priceCache;
}

// Schedule automatic daily background refresh every 24 hours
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

  // API Endpoint: GET /api/bhx-prices?force=1&items=item1,item2
  if (parsedUrl.pathname === '/api/bhx-prices') {
    const force = parsedUrl.searchParams.get('force') === '1';
    const rawItems = parsedUrl.searchParams.get('items');
    const items = rawItems ? rawItems.split('|').filter(Boolean) : Object.keys(BHX_SEARCH_TERMS);

    const data = await runDailyPriceCheck(items, force);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
    return;
  }

  // Serve static files (index.html, config.js, dishes.js)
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
