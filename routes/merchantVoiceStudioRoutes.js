const express = require("express");
const https = require("https");

const GEMINI_HOST = "generativelanguage.googleapis.com";
const PREFERRED_MODELS = [
  process.env.GEMINI_MODEL || "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
];

// แผนผังหมวดหมู่สินค้าละเอียดแยกตามประเภทร้าน (ให้ไซรัสแนะนำและถาม-ตอบได้ตรงประเภทร้าน)
const SUB_CATEGORIES_BY_SHOP_TYPE = {
  FOOD: [
    "เมนูผัด", "เมนูทอด", "เมนูต้ม", "เมนูยำ", "เมนูแกง",
    "ปิ้งย่าง / เผา", "ส้มตำ / อาหารอีสาน", "อาหารจานเดียว",
    "กับข้าว", "ของหวาน / ขนมไทย", "เครื่องดื่ม",
  ],
  CAFE: [
    "กาแฟร้อน", "กาแฟเย็น", "กาแฟปั่น",
    "ชา / นมร้อน", "ชา / นมเย็น", "ชา / นมปั่น",
    "น้ำผลไม้ปั่น", "น้ำผลไม้ไม่ปั่น / คั้นสด", "อิตาเลียนโซดา",
    "เบเกอรี่ / เค้ก", "ของทานเล่น",
  ],
  CONVENIENCE: [
    "อาหารสด", "ผักสดและผลไม้", "เนื้อสด (หมู/ไก่/วัว)", "ปลาสดและอาหารทะเล",
    "อาหารแปรรูปและแช่แข็ง", "อาหารกระป๋องและบะหมี่", "เครื่องปรุงรสและน้ำมัน",
    "เครื่องดื่มและนม", "ขนมขบเคี้ยว", "ของใช้ส่วนตัวและเครื่องสำอาง",
    "ของใช้ในบ้านและน้ำยาซักผ้า", "สินค้าสะดวกซื้อทั่วไป",
  ],
  FASHION_BEAUTY: [
    "เสื้อผ้าผู้หญิง", "เสื้อผ้าผู้ชาย", "เสื้อผ้าเด็ก",
    "เครื่องสำอาง / เมคอัพ", "สกินแคร์ / บำรุงผิว",
    "น้ำหอม", "กระเป๋า / รองเท้า", "เครื่องประดับ",
  ],
  GENERAL: [
    "สินค้าขายดี", "สินค้าทั่วไป", "อุปกรณ์ในบ้าน / เกษตร / ช่าง",
    "อาหารและเครื่องดื่ม", "ชุดเซ็ตสุดคุ้ม", "บริการอื่นๆ",
  ],
};

function detectShopCategoryProfile(shopTypeName = "", shopName = "") {
  const s = `${shopTypeName} ${shopName}`.toLowerCase();
  if (/(กาแฟ|คาเฟ่|เครื่องดื่ม|ชาไข่มุก|เบเกอรี่|coffee|cafe)/.test(s)) {
    return { key: "CAFE", label: "ร้านกาแฟ / เครื่องดื่ม / คาเฟ่", sub_categories: SUB_CATEGORIES_BY_SHOP_TYPE.CAFE };
  }
  if (/(อาหาร|สเต็ก|ส้มตำ|ก๋วยเตี๋ยว|ตามสั่ง|ข้าว|ภัตตาคาร|ยำ)/.test(s)) {
    return { key: "FOOD", label: "ร้านอาหาร", sub_categories: SUB_CATEGORIES_BY_SHOP_TYPE.FOOD };
  }
  if (/(สะดวกซื้อ|ของชำ|โชห่วย|ปลีก|ตลาดสด|ผัก|ผลไม้|เนื้อ|มินิมาร์ท)/.test(s)) {
    return { key: "CONVENIENCE", label: "ร้านสะดวกซื้อ / ของชำ / ตลาดสด", sub_categories: SUB_CATEGORIES_BY_SHOP_TYPE.CONVENIENCE };
  }
  if (/(เสื้อผ้า|แฟชั่น|ความงาม|เครื่องสำอาง|เสริมสวย)/.test(s)) {
    return { key: "FASHION_BEAUTY", label: "ร้านเสื้อผ้า / แฟชั่น / ความงาม", sub_categories: SUB_CATEGORIES_BY_SHOP_TYPE.FASHION_BEAUTY };
  }
  return { key: "GENERAL", label: shopTypeName || "ร้านค้าชุมชน", sub_categories: SUB_CATEGORIES_BY_SHOP_TYPE.GENERAL };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpsJsonRequest(hostname, method, path, bodyObj = null, timeoutMs = 45000, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const options = {
      hostname,
      port: 443,
      path,
      method,
      headers: {
        "Content-Type": "application/json",
        ...extraHeaders,
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    };
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
        resolve({ status: res.statusCode || 0, data: parsed });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("HTTPS timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractJsonObject(rawText) {
  if (!rawText) throw new Error("AI ไม่ได้ส่งข้อความตอบกลับ");
  let cleaned = String(rawText).trim();
  cleaned = cleaned.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim();
  const f = cleaned.indexOf("{");
  const l = cleaned.lastIndexOf("}");
  if (f !== -1 && l !== -1) cleaned = cleaned.slice(f, l + 1);
  return JSON.parse(cleaned);
}

async function callGeminiJSON({ apiKey, systemInstruction, parts }) {
  const cleanKey = String(apiKey || "").trim();
  const modelsToTry = [...new Set(PREFERRED_MODELS.filter(Boolean))];
  let lastError = null;
  for (const model of modelsToTry) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const body = {
          contents: [{ role: "user", parts }],
          generationConfig: { temperature: 0.25, maxOutputTokens: 2048, responseMimeType: "application/json" },
        };
        if (systemInstruction) body.systemInstruction = { parts: [{ text: systemInstruction }] };
        const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
        const res = await httpsJsonRequest(GEMINI_HOST, "POST", path, body, 45000);
        if (res.status !== 200) {
          const msg = res.data?.error?.message || `Gemini HTTP ${res.status}`;
          lastError = new Error(`[${res.status}] ${msg}`);
          if (res.status === 401 || res.status === 403) throw lastError;
          if (res.status === 503 && attempt === 1) { await sleep(1500); continue; }
          break;
        }
        const text = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (!text) { lastError = new Error("คำตอบว่างเปล่า"); break; }
        return extractJsonObject(text);
      } catch (err) {
        lastError = err;
        if (/\[401\]|\[403\]/.test(err.message)) throw err;
        break;
      }
    }
  }
  throw lastError || new Error("เชื่อมต่อ Gemini API ไม่สำเร็จ");
}

let merchantSchemaPromise = null;
function ensureMerchantStudioSchema(pgPool) {
  if (!merchantSchemaPromise) {
    merchantSchemaPromise = pgPool
      .query(`
        ALTER TABLE shops
          ADD COLUMN IF NOT EXISTS story_text TEXT,
          ADD COLUMN IF NOT EXISTS years_open INT,
          ADD COLUMN IF NOT EXISTS shop_highlight TEXT;
        ALTER TABLE shop_menu_items
          ADD COLUMN IF NOT EXISTS barcode VARCHAR(80),
          ADD COLUMN IF NOT EXISTS product_story TEXT,
          ADD COLUMN IF NOT EXISTS sub_category VARCHAR(100),
          ADD COLUMN IF NOT EXISTS variant_options JSONB DEFAULT '[]'::jsonb,
          ADD COLUMN IF NOT EXISTS unit_name VARCHAR(40) DEFAULT 'ชิ้น',
          ADD COLUMN IF NOT EXISTS stock_qty INT DEFAULT 0,
          ADD COLUMN IF NOT EXISTS min_stock_alert INT DEFAULT 5,
          ADD COLUMN IF NOT EXISTS reward_points INT DEFAULT 0,
          ADD COLUMN IF NOT EXISTS pack_size INT DEFAULT 1,
          ADD COLUMN IF NOT EXISTS pack_price NUMERIC(12,2),
          ADD COLUMN IF NOT EXISTS discount_value NUMERIC(12,2) DEFAULT 0,
          ADD COLUMN IF NOT EXISTS discount_type VARCHAR(20) DEFAULT 'BAHT',
          ADD COLUMN IF NOT EXISTS is_bundle_set BOOLEAN DEFAULT FALSE,
          ADD COLUMN IF NOT EXISTS bundle_items_json JSONB DEFAULT '[]'::jsonb;
        CREATE TABLE IF NOT EXISTS master_barcode_catalog (
          barcode VARCHAR(80) PRIMARY KEY,
          product_name VARCHAR(255) NOT NULL,
          brand VARCHAR(140),
          category_name VARCHAR(120) DEFAULT 'สินค้าทั่วไป',
          sub_category VARCHAR(120),
          unit_name VARCHAR(40) DEFAULT 'ชิ้น',
          weight_grams INT,
          suggested_price NUMERIC(12,2),
          default_image_url TEXT,
          description TEXT,
          source VARCHAR(40) DEFAULT 'OPENFOODFACTS_TH',
          usage_count INT DEFAULT 1,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `)
      .catch((err) => console.error("[ensureMerchantStudioSchema] warning:", err.message));
  }
  return merchantSchemaPromise;
}

// ค้นบาร์โค้ด 3 ชั้น: 1) master_barcode_catalog ใน Neon DB -> 2) Open Food Facts API สด (และจำลงคลังกลางให้ทันที)
async function lookupBarcodeHybrid(pgPool, rawCode) {
  await ensureMerchantStudioSchema(pgPool);
  const code = String(rawCode || "").replace(/\s+/g, "").trim();
  if (!code) return null;

  // ชั้นที่ 1: ค้นในคลังกลางของเราเอง (เร็ว < 15ms)
  const localRes = await pgPool.query(
    `SELECT * FROM master_barcode_catalog WHERE barcode = $1 LIMIT 1`,
    [code]
  );
  if (localRes.rowCount > 0) {
    await pgPool.query(
      `UPDATE master_barcode_catalog SET usage_count = COALESCE(usage_count, 0) + 1 WHERE barcode = $1`,
      [code]
    ).catch(() => {});
    return { found: true, source: "BANRAO_CATALOG", item: localRes.rows[0] };
  }

  // ชั้นที่ 2: ค้นสดจาก Open Food Facts Global/Thailand API แล้วแคชเก็บลงคลังกลางของเราทันที
  try {
    const offRes = await httpsJsonRequest(
      "world.openfoodfacts.org",
      "GET",
      `/api/v2/product/${encodeURIComponent(code)}.json?fields=code,product_name,product_name_th,brands,categories,quantity,image_front_small_url`,
      null,
      10000,
      { "User-Agent": "BanraoPOS/1.0" }
    );
    const p = offRes.data?.product;
    if (offRes.status === 200 && offRes.data?.status === 1 && p) {
      const name = String(p.product_name_th || p.product_name || "").trim();
      if (name) {
        const brand = String(p.brands || "").split(",")[0].trim();
        const img = p.image_front_small_url || null;
        const desc = p.quantity ? `ปริมาณสุทธิ ${p.quantity}` : "";
        const ins = await pgPool.query(
          `INSERT INTO master_barcode_catalog (
             barcode, product_name, brand, category_name, default_image_url, description, source
           ) VALUES ($1, $2, $3, 'สินค้าสะดวกซื้อทั่วไป', $4, $5, 'OPENFOODFACTS_LIVE')
           ON CONFLICT (barcode) DO UPDATE SET updated_at = NOW()
           RETURNING *`,
          [code, name.slice(0, 250), brand || null, img, desc || null]
        );
        return { found: true, source: "OPENFOODFACTS_LIVE", item: ins.rows[0] };
      }
    }
  } catch {}

  return { found: false, source: "NOT_FOUND", item: null };
}

// ดึงภาพรวมความพร้อมของร้าน (รูป 3-10 ภาพ, สตอรี่ร้าน, สินค้าทั้งหมด, รายการสต็อกต่ำกว่าลิมิต)
async function getShopStudioSnapshot(pgPool, shopId) {
  await ensureMerchantStudioSchema(pgPool);

  const shopRes = await pgPool.query(
    `SELECT s.*, COALESCE(mst.name_th, 'ร้านค้าชุมชน') AS shop_type_name
     FROM shops s
     LEFT JOIN master_shop_types mst ON mst.shop_type_id = s.shop_type_id
     WHERE s.shop_id = $1 LIMIT 1`,
    [shopId]
  );
  if (shopRes.rowCount === 0) return null;
  const shop = shopRes.rows[0];

  const galRes = await pgPool.query(
    `SELECT gallery_id, image_url, sort_order FROM shop_galleries
     WHERE shop_id = $1 ORDER BY sort_order ASC, created_at ASC`,
    [shopId]
  );
  const gallery = galRes.rows || [];
  const totalPhotos = gallery.length + (shop.cover_image_url ? 1 : 0);

  const itemsRes = await pgPool.query(
    `SELECT item_id, item_name, description, product_story, price::float AS price,
            cost_price::float AS cost_price, image_url, is_available,
            allow_dine_in, allow_pickup, allow_delivery,
            barcode, sub_category, variant_options, unit_name,
            COALESCE(stock_qty, 0)::int AS stock_qty,
            COALESCE(min_stock_alert, 5)::int AS min_stock_alert,
            COALESCE(reward_points, 0)::int AS reward_points,
            COALESCE(pack_size, 1)::int AS pack_size,
            pack_price::float AS pack_price,
            COALESCE(discount_value, 0)::float AS discount_value,
            COALESCE(discount_type, 'BAHT') AS discount_type,
            COALESCE(is_bundle_set, FALSE) AS is_bundle_set,
            bundle_items_json, quality_grade
     FROM shop_menu_items
     WHERE shop_id = $1
     ORDER BY created_at DESC`,
    [shopId]
  );
  const products = itemsRes.rows || [];

  const lowStockItems = products.filter(
    (p) => p.is_available && Number(p.stock_qty) <= Number(p.min_stock_alert)
  );
  const hasStory = Boolean(String(shop.story_text || "").trim().length >= 20);
  const hasEnoughPhotos = totalPhotos >= 3;
  const categoryProfile = detectShopCategoryProfile(shop.shop_type_name, shop.shop_name);

  const catalogCountRes = await pgPool
    .query(`SELECT COUNT(*)::int AS cnt FROM master_barcode_catalog`)
    .catch(() => ({ rows: [{ cnt: 0 }] }));

  return {
    shop,
    gallery,
    products,
    low_stock_items: lowStockItems,
    category_profile: categoryProfile,
    readiness: {
      photo_count: totalPhotos,
      photo_min: 3,
      photo_max: 10,
      has_enough_photos: hasEnoughPhotos,
      has_story: hasStory,
      product_count: products.length,
      low_stock_count: lowStockItems.length,
      master_catalog_count: catalogCountRes.rows[0]?.cnt || 0,
      is_onboarding_complete: hasEnoughPhotos && hasStory && products.length > 0,
    },
  };
}

module.exports = function createMerchantVoiceStudioRoutes(pgPool) {
  const router = express.Router();
  router.use(express.json({ limit: "15mb" }));

  ensureMerchantStudioSchema(pgPool);

  // 1. ดึงรายชื่อร้านของเจ้าของบัญชีนี้
  router.get("/merchant-voice/my-shops", async (req, res) => {
    try {
      await ensureMerchantStudioSchema(pgPool);
      const { account_id } = req.query;
      if (!account_id) return res.status(400).json({ success: false, message: "กรุณาระบุ account_id" });
      const r = await pgPool.query(
        `SELECT s.shop_id, s.shop_name, s.status, s.cover_image_url, s.story_text,
                COALESCE(mst.name_th, 'ร้านค้าชุมชน') AS shop_type_name
         FROM shops s
         LEFT JOIN master_shop_types mst ON mst.shop_type_id = s.shop_type_id
         WHERE s.owner_account_id = $1
         ORDER BY s.created_at DESC`,
        [account_id]
      );
      res.json({ success: true, items: r.rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 2. โหลดความพร้อมของร้าน + รายการสินค้า + สต็อกต่ำกว่าลิมิต
  router.get("/merchant-voice/shop-readiness/:shop_id", async (req, res) => {
    try {
      const snap = await getShopStudioSnapshot(pgPool, req.params.shop_id);
      if (!snap) return res.status(404).json({ success: false, message: "ไม่พบร้านค้านี้" });
      res.json({ success: true, data: snap });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 3. เพิ่มรูปภาพร้านหลายมุมมอง (แนะนำ 3 - สูงสุด 10 ภาพ)
  router.post("/merchant-voice/shop-gallery/:shop_id", async (req, res) => {
    try {
      const { shop_id } = req.params;
      const { image_url } = req.body || {};
      if (!image_url) return res.status(400).json({ success: false, message: "กรุณาส่ง URL รูปภาพ" });

      const cntRes = await pgPool.query(
        `SELECT COUNT(*)::int AS cnt FROM shop_galleries WHERE shop_id = $1`,
        [shop_id]
      );
      if (cntRes.rows[0].cnt >= 10) {
        return res.status(400).json({ success: false, message: "อัปโหลดรูปร้านครบสูงสุด 10 ภาพแล้วค่ะ" });
      }
      const ins = await pgPool.query(
        `INSERT INTO shop_galleries (shop_id, image_url, sort_order)
         VALUES ($1, $2, $3) RETURNING *`,
        [shop_id, image_url, cntRes.rows[0].cnt + 1]
      );
      res.json({ success: true, data: ins.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.delete("/merchant-voice/shop-gallery/:gallery_id", async (req, res) => {
    try {
      await pgPool.query(`DELETE FROM shop_galleries WHERE gallery_id = $1`, [req.params.gallery_id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 4. ค้นหาบาร์โค้ดแบบ Hybrid (DB คลังกลาง -> Open Food Facts API สด) + เช็กว่าในร้านมีสินค้านี้อยู่แล้วหรือยัง
  router.get("/merchant-voice/barcode/:code", async (req, res) => {
    try {
      const code = String(req.params.code || "").trim();
      const { shop_id } = req.query;
      const lookup = await lookupBarcodeHybrid(pgPool, code);

      let existingInShop = null;
      if (shop_id) {
        const exRes = await pgPool.query(
          `SELECT * FROM shop_menu_items WHERE shop_id = $1 AND barcode = $2 LIMIT 1`,
          [shop_id, code]
        );
        if (exRes.rowCount > 0) existingInShop = exRes.rows[0];
      }

      res.json({
        success: true,
        barcode: code,
        existing_in_shop: existingInShop,
        catalog_found: Boolean(lookup?.found),
        catalog_source: lookup?.source || "NOT_FOUND",
        catalog_item: lookup?.item || null,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 5. สแกนบาร์โค้ด/ฉลากสินค้าจากภาพถ่ายด้วย Gemini Vision (ใช้ได้ทุกเครื่องรวม iPhone)
  router.post("/merchant-voice/scan-barcode-image", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) return res.status(500).json({ success: false, message: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY" });
    const { image_base64, shop_id } = req.body || {};
    if (!image_base64) return res.status(400).json({ success: false, message: "กรุณาถ่ายภาพสินค้าหรือบาร์โค้ด" });

    try {
      let cleanBase64 = String(image_base64).trim();
      let mime = "image/jpeg";
      const m = cleanBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (m) { mime = m[1]; cleanBase64 = m[2]; }

      const ai = await callGeminiJSON({
        apiKey,
        systemInstruction: `
คุณคือระบบอ่านบาร์โค้ดและฉลากสินค้าจากภาพถ่ายสำหรับร้านค้าในไทย
- อ่านเลขบาร์โค้ด (ตัวเลข 8-14 หลัก ถ้าเห็นในภาพ)
- อ่านชื่อสินค้า ยี่ห้อ ปริมาณ/น้ำหนัก และราคาป้าย (ถ้าเห็น)
- แนะนำหมวดหมู่สินค้าภาษาไทยที่เหมาะสม
ตอบเป็น JSON เท่านั้น:
{
  "barcode": "",
  "product_name": "",
  "brand": "",
  "sub_category": "",
  "unit_name": "ชิ้น",
  "suggested_price": null,
  "description": ""
}`,
        parts: [
          { text: "อ่านบาร์โค้ดและรายละเอียดสินค้าจากภาพนี้" },
          { inlineData: { mimeType: mime, data: cleanBase64 } },
        ],
      });

      const code = String(ai.barcode || "").replace(/\D/g, "");
      let catalogLookup = null;
      let existingInShop = null;
      if (code) {
        catalogLookup = await lookupBarcodeHybrid(pgPool, code);
        if (shop_id) {
          const exRes = await pgPool.query(
            `SELECT * FROM shop_menu_items WHERE shop_id = $1 AND barcode = $2 LIMIT 1`,
            [shop_id, code]
          );
          if (exRes.rowCount > 0) existingInShop = exRes.rows[0];
        }
      }

      res.json({
        success: true,
        barcode: code,
        ai_extracted: ai,
        catalog_found: Boolean(catalogLookup?.found),
        catalog_item: catalogLookup?.item || null,
        existing_in_shop: existingInShop,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 6. สมองผู้ช่วยเสียง "ไซรัส" ประจำสตูดิโอเจ้าของร้าน — พาทำทีละขั้น บันทึกทันที ควบคุมราคา/สต็อก/ลิมิต/คะแนน/เซ็ตด้วยเสียง 100%
  router.post("/merchant-voice/assistant", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) return res.status(500).json({ success: false, reply_speech: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY ค่ะ" });

    const {
      shop_id,
      user_name = "เจ้าของร้าน",
      user_message = "",
      messages = [],
      draft_state = {},
      scanned_product = null,
    } = req.body || {};

    if (!shop_id) return res.status(400).json({ success: false, reply_speech: "กรุณาเลือกร้านค้าก่อนนะคะ" });

    try {
      const snap = await getShopStudioSnapshot(pgPool, shop_id);
      if (!snap) return res.status(404).json({ success: false, reply_speech: "ไม่พบร้านค้านี้ค่ะ" });

      const { shop, products, low_stock_items, category_profile, readiness } = snap;
      const recentHistory = (Array.isArray(messages) ? messages : [])
        .slice(-14)
        .map((m) => `${m.role === "user" ? "เจ้าของร้าน" : "ไซรัส"}: ${m.text}`)
        .join("\n");

      const systemInstruction = `
คุณคือ "ไซรัส" (Cyrus) ผู้ช่วยหญิงมืออาชีพด้านการตลาดและการจัดการร้านค้าประจำระบบ Banrao
บุคลิกและกติกาภาษา:
- เป็นผู้หญิง แทนตัวเองว่า "ไซรัส" เสมอ (ห้ามใช้ "ผม" หรือ "ครับ" เด็ดขาด!)
- ใช้คำลงท้ายสุภาพผู้หญิงให้ถูกหลัก: บอกเล่า "ค่ะ", คำถาม "คะ", อ่อนโยน "นะคะ" (ห้ามเขียน "นะค่ะ")
- พูดอบอุ่น ให้กำลังใจ ชวนคุยเป็นธรรมชาติ กระชับ ไม่ต้องให้เจ้าของร้านจิ้มปุ่มเอง

บทบาทสำคัญของคุณในการพาเจ้าของร้านทำทีละขั้น (Step-by-Step Auto-Save):
1) **ขั้นสตอรี่ร้านค้า (ทำเฉพาะตอนที่ has_story = false เท่านั้น! ถ้ามีแล้วห้ามถามซ้ำอีก!):**
   - อธิบายสั้นๆ ว่าทำไมสตอรี่ร้านถึงสำคัญ เพราะ "ไซรัสจะเป็นคนเอาเรื่องราวของร้านไปเล่าดึงดูดลูกค้าให้อยากมาร้าน"
   - ถามนำทีละคำถามแบบสบายๆ เช่น "ทำไมถึงเปิดร้านนี้คะ เปิดมากี่ปีแล้ว และอะไรคือทีเด็ดที่ลูกค้าต้องมาลอง?"
   - พอเจ้าของร้านเล่ามา (แม้แค่ 1–2 ประโยค) ให้คุณช่วยเรียบเรียงเป็น **"สตอรี่ร้านค้า"** ที่อ่านแล้วชวนน้ำลายสอ/ชวนซื้อ พร้อมส่ง action = "SAVE_SHOP_STORY" เพื่อบันทึกทันทีไม่ต้องรอจบทุกขั้นตอน!
2) **ขั้นเพิ่มสินค้าและสตอรี่สินค้า (แยกตามประเภทร้านอย่างเหมาะสม):**
   - ประเภทร้านนี้คือ: "${category_profile.label}"
   - หมวดย่อยที่เหมาะกับร้านนี้: ${category_profile.sub_categories.join(", ")}
   - กรณีร้านอาหาร/คาเฟ่: ถามชื่อเมนู หมวด (ผัด/ทอด/ต้ม/ยำ/แกง หรือ กาแฟ ร้อน/เย็น/ปั่น) ราคา จุดเด่น/เรื่องเล่าเมนู (แล้วช่วยแต่งเป็น product_story ให้น่ากิน)
   - กรณีร้านสะดวกซื้อ/มีบาร์โค้ด: ชวนสแกนบาร์โค้ดได้เลย (ส่ง ui_action = "OPEN_SCANNER" หากเจ้าของร้านพูดว่า "สแกนบาร์โค้ด") หากมี scanned_product แนบมา ให้ใช้ชื่อและบาร์โค้ดนั้นถามแค่ **ราคาขาย, จำนวนสต็อก, ลิมิตแจ้งเตือนต้องสั่งเพิ่ม, และคะแนนสะสม** แล้วบันทึกทันที!
   - เมื่อได้ข้อมูลสินค้าครบ (ชื่อ + ราคา) และเจ้าของร้านตกลงหรือให้ข้อมูลชัดเจน ให้บันทึกทีละรายการทันที (action = "CREATE_PRODUCT") แล้วถามต่อว่าจะเพิ่มรายการถัดไปไหม
3) **ขั้นแก้ไขราคา เดี่ยว / เป็นแพ็ก-เซ็ต / เป็นบาท / เป็น % / สต็อก / ลิมิต / ส่วนลด / คะแนน:**
   - แก้รายชิ้น: action = "UPDATE_PRODUCT" (แก้ได้ทั้ง price, stock_qty, min_stock_alert, reward_points, pack_size, pack_price, discount_value, discount_type, product_story, sub_category)
   - ปรับราคาหรือลดราคาแบบกลุ่ม (รายหมวดหรือทั้งร้าน เป็นบาทหรือเป็น %): action = "BULK_PRICE_UPDATE"
     * ตัวอย่าง: "ลดราคาหมวดเครื่องดื่ม 10 เปอร์เซ็นต์" -> scope="SUB_CATEGORY", target_sub_category="เครื่องดื่ม", mode="DISCOUNT", unit="PERCENT", amount=10
     * ตัวอย่าง: "ขึ้นราคาสินค้าทุกชิ้นในร้าน 5 บาท" -> scope="ALL", mode="INCREASE_PRICE", unit="BAHT", amount=5
     * ตัวอย่าง: "ปรับลดราคาขายสินค้าทั้งหมด 5 เปอร์เซ็นต์" -> scope="ALL", mode="DECREASE_PRICE", unit="PERCENT", amount=5
   - สร้างชุดเซ็ตสุดคุ้ม: action = "CREATE_BUNDLE_SET" (เช่น "สร้างเซ็ต กาแฟเย็นกับเค้ก ราคา 99 บาท")
4) **แจ้งเตือนสินค้าใกล้หมดสต็อก:** สามารถรายงานรายการจาก low_stock_items และรับคำสั่งเติมสต็อก (เช่น "เติมสต็อกโค้กอีก 24 ขวด") ได้ทันที

ตอบกลับเป็น JSON เท่านั้น:
{
  "reply_speech": "คำพูดภาษาไทยแบบผู้หญิง กระชับ อบอุ่น จบด้วยคำถามชวนคุยต่อ",
  "action_to_execute": "NONE" | "SAVE_SHOP_STORY" | "CREATE_PRODUCT" | "UPDATE_PRODUCT" | "BULK_PRICE_UPDATE" | "CREATE_BUNDLE_SET",
  "ui_action": "NONE" | "OPEN_SCANNER" | "OPEN_GALLERY_UPLOAD",
  "data_payload": {
    "story_text": "",
    "years_open": null,
    "shop_highlight": "",
    "item_id": null,
    "item_name": "",
    "barcode": "",
    "sub_category": "",
    "variant_options": [],
    "price": null,
    "cost_price": null,
    "unit_name": "ชิ้น",
    "stock_qty": null,
    "stock_delta": null,
    "min_stock_alert": null,
    "reward_points": null,
    "pack_size": null,
    "pack_price": null,
    "discount_value": null,
    "discount_type": "BAHT",
    "product_story": "",
    "quality_grade": "",
    "allow_dine_in": true,
    "allow_pickup": true,
    "allow_delivery": true,
    "bundle_items": [],
    "bulk_scope": "ALL",
    "bulk_sub_category": "",
    "bulk_mode": "DISCOUNT",
    "bulk_unit": "PERCENT",
    "bulk_amount": 0
  },
  "updated_draft_state": {}
}
`;

      const userPrompt = `
ร้านค้า: "${shop.shop_name}" (ประเภท: ${shop.shop_type_name} -> กลุ่ม ${category_profile.label})
เจ้าของร้าน: คุณ${user_name}
สถานะความพร้อมของร้าน:
- จำนวนภาพร้าน: ${readiness.photo_count} ภาพ (แนะนำ 3–10 ภาพ, ครบขั้นต่ำหรือยัง: ${readiness.has_enough_photos ? "ครบแล้ว" : "ยังไม่ครบ"})
- สตอรี่ร้านค้า: ${readiness.has_story ? `มีแล้ว ("${shop.story_text}") -> ห้ามถามทำสตอรี่ร้านซ้ำอีก!` : "ยังไม่มี -> ควรช่วยถามนำเพื่อเขียนสตอรี่ร้านก่อน"}
- สินค้าในร้านทั้งหมด: ${products.length} รายการ
- สินค้าใกล้หมดสต็อก (<= ลิมิต ต้องสั่งเพิ่ม): ${JSON.stringify(low_stock_items.map((x) => ({ item_id: x.item_id, item_name: x.item_name, stock_qty: x.stock_qty, min_stock_alert: x.min_stock_alert })))}

สินค้าที่เพิ่งสแกนบาร์โค้ดเข้ามาตอนนี้:
${JSON.stringify(scanned_product)}

รายการสินค้าปัจจุบันในร้าน (25 รายการล่าสุด):
${JSON.stringify(products.slice(0, 25).map((p) => ({
  item_id: p.item_id, item_name: p.item_name, barcode: p.barcode, sub_category: p.sub_category,
  price: p.price, stock_qty: p.stock_qty, min_stock_alert: p.min_stock_alert,
  reward_points: p.reward_points, pack_size: p.pack_size, pack_price: p.pack_price,
  discount_value: p.discount_value, discount_type: p.discount_type
})))}

draft_state: ${JSON.stringify(draft_state)}
ประวัติการคุยล่าสุด:\n${recentHistory || "(เริ่มใหม่)"}
คำพูดล่าสุดของเจ้าของร้าน: "${user_message}"
`;

      const ai = await callGeminiJSON({ apiKey, systemInstruction, parts: [{ text: userPrompt }] });

      let replySpeech = ai.reply_speech || "ขออภัยค่ะ ไซรัสได้ยินไม่ชัด รบกวนพูดอีกครั้งนะคะ";
      const action = String(ai.action_to_execute || "NONE").toUpperCase();
      const uiAction = String(ai.ui_action || "NONE").toUpperCase();
      const p = ai.data_payload || {};
      let dataChanged = false;
      let savedNotice = "";

      // === ACTION 1: บันทึกสตอรี่ร้านค้าทันที ===
      if (action === "SAVE_SHOP_STORY" && String(p.story_text || "").trim()) {
        await pgPool.query(
          `UPDATE shops
           SET story_text = $1,
               description = COALESCE(NULLIF(description, ''), $1),
               years_open = COALESCE($2, years_open),
               shop_highlight = COALESCE(NULLIF($3, ''), shop_highlight),
               updated_at = NOW()
           WHERE shop_id = $4`,
          [
            String(p.story_text).trim(),
            p.years_open ? parseInt(p.years_open, 10) : null,
            String(p.shop_highlight || "").trim(),
            shop_id,
          ]
        );
        dataChanged = true;
        savedNotice = "บันทึกสตอรี่ร้านค้าเรียบร้อยแล้วค่ะ";
      }

      // === ACTION 2: เพิ่มสินค้าใหม่ / ชุดเซ็ต พร้อมบันทึกลงคลังบาร์โค้ดกลางอัตโนมัติ ===
      else if (action === "CREATE_PRODUCT" || action === "CREATE_BUNDLE_SET") {
        const name = String(p.item_name || scanned_product?.product_name || "").trim();
        const priceVal = Number(p.price ?? 0);
        if (!name || priceVal <= 0) {
          replySpeech = "รบกวนยืนยันชื่อสินค้าและราคาขายเป็นตัวเลขอีกนิดนะคะ ไซรัสจะได้บันทึกให้เลยค่ะ";
        } else {
          const cleanBarcode = String(p.barcode || scanned_product?.barcode || "").replace(/\s+/g, "") || null;
          const imgUrl = scanned_product?.default_image_url || null;
          const subCat = String(p.sub_category || scanned_product?.category_name || category_profile.sub_categories[0] || "สินค้าทั่วไป").trim();
          const stockQty = p.stock_qty !== null && p.stock_qty !== undefined ? Math.max(0, parseInt(p.stock_qty, 10) || 0) : 10;
          const minAlert = p.min_stock_alert !== null && p.min_stock_alert !== undefined ? Math.max(0, parseInt(p.min_stock_alert, 10) || 0) : 5;
          const points = p.reward_points !== null && p.reward_points !== undefined ? Math.max(0, parseInt(p.reward_points, 10) || 0) : 0;
          const packSize = p.pack_size ? Math.max(1, parseInt(p.pack_size, 10)) : 1;
          const packPrice = p.pack_price ? Number(p.pack_price) : null;
          const discVal = p.discount_value ? Math.max(0, Number(p.discount_value)) : 0;
          const discType = String(p.discount_type || "BAHT").toUpperCase() === "PERCENT" ? "PERCENT" : "BAHT";
          const isBundle = action === "CREATE_BUNDLE_SET" || Boolean(p.bundle_items?.length);
          const story = String(p.product_story || "").trim();

          await pgPool.query(
            `INSERT INTO shop_menu_items (
               shop_id, item_name, description, product_story, price, cost_price, image_url,
               is_available, allow_dine_in, allow_pickup, allow_delivery,
               barcode, sub_category, variant_options, unit_name,
               stock_qty, min_stock_alert, reward_points,
               pack_size, pack_price, discount_value, discount_type,
               is_bundle_set, bundle_items_json, quality_grade
             ) VALUES (
               $1,$2,$3,$4,$5,$6,$7,
               TRUE,$8,$9,$10,
               $11,$12,$13,$14,
               $15,$16,$17,
               $18,$19,$20,$21,
               $22,$23,$24
             )`,
            [
              shop_id, name, story || scanned_product?.description || "", story || null,
              priceVal, p.cost_price ? Number(p.cost_price) : null, imgUrl,
              p.allow_dine_in !== false, p.allow_pickup !== false, p.allow_delivery !== false,
              cleanBarcode, subCat, JSON.stringify(Array.isArray(p.variant_options) ? p.variant_options : []),
              String(p.unit_name || "ชิ้น").trim(),
              stockQty, minAlert, points,
              packSize, packPrice, discVal, discType,
              isBundle, JSON.stringify(Array.isArray(p.bundle_items) ? p.bundle_items : []),
              String(p.quality_grade || "มาตรฐานคัดสรรชุมชน").trim(),
            ]
          );

          // Crowdsourced Auto-Learn: ถ้ามีบาร์โค้ดใหม่ ให้เก็บเข้าคลังกลางเพื่อให้ร้านอื่นสแกนเจอทันที!
          if (cleanBarcode) {
            await pgPool.query(
              `INSERT INTO master_barcode_catalog (
                 barcode, product_name, category_name, unit_name, suggested_price, default_image_url, source
               ) VALUES ($1,$2,$3,$4,$5,$6,'BANRAO_MERCHANT')
               ON CONFLICT (barcode) DO UPDATE SET
                 usage_count = COALESCE(master_barcode_catalog.usage_count, 0) + 1,
                 updated_at = NOW()`,
              [cleanBarcode, name, subCat, String(p.unit_name || "ชิ้น"), priceVal, imgUrl]
            ).catch(() => {});
          }

          dataChanged = true;
          savedNotice = `บันทึกสินค้า "${name}" ราคา ฿${priceVal.toLocaleString()} เรียบร้อยค่ะ`;
        }
      }

      // === ACTION 3: แก้ไขสินค้ารายชิ้น (ราคา / แพ็ก / ส่วนลด / สต็อก / เติมสต็อก / ลิมิต / คะแนน / สตอรี่) ===
      else if (action === "UPDATE_PRODUCT") {
        let target = products.find((x) => x.item_id === p.item_id);
        if (!target && p.barcode) target = products.find((x) => x.barcode === String(p.barcode).trim());
        if (!target && p.item_name) {
          const nm = String(p.item_name).toLowerCase().trim();
          target = products.find((x) => x.item_name.toLowerCase().includes(nm));
        }

        if (!target) {
          replySpeech = "ไซรัสยังไม่เจอชื่อสินค้าที่ต้องการแก้ไขในร้านค่ะ รบกวนบอกชื่อสินค้าอีกครั้งนะคะ";
        } else {
          const nextPrice = p.price !== null && p.price !== undefined ? Number(p.price) : target.price;
          let nextStock = target.stock_qty;
          if (p.stock_delta !== null && p.stock_delta !== undefined) {
            nextStock = Math.max(0, Number(target.stock_qty) + parseInt(p.stock_delta, 10));
          } else if (p.stock_qty !== null && p.stock_qty !== undefined) {
            nextStock = Math.max(0, parseInt(p.stock_qty, 10));
          }
          const nextMinAlert = p.min_stock_alert !== null && p.min_stock_alert !== undefined ? Math.max(0, parseInt(p.min_stock_alert, 10)) : target.min_stock_alert;
          const nextPoints = p.reward_points !== null && p.reward_points !== undefined ? Math.max(0, parseInt(p.reward_points, 10)) : target.reward_points;
          const nextPackSize = p.pack_size ? Math.max(1, parseInt(p.pack_size, 10)) : target.pack_size;
          const nextPackPrice = p.pack_price !== null && p.pack_price !== undefined ? Number(p.pack_price) : target.pack_price;
          const nextDiscVal = p.discount_value !== null && p.discount_value !== undefined ? Math.max(0, Number(p.discount_value)) : target.discount_value;
          const nextDiscType = p.discount_type ? (String(p.discount_type).toUpperCase() === "PERCENT" ? "PERCENT" : "BAHT") : target.discount_type;
          const nextStory = p.product_story ? String(p.product_story).trim() : target.product_story;
          const nextSubCat = p.sub_category ? String(p.sub_category).trim() : target.sub_category;

          await pgPool.query(
            `UPDATE shop_menu_items
             SET price = $1, stock_qty = $2, min_stock_alert = $3, reward_points = $4,
                 pack_size = $5, pack_price = $6, discount_value = $7, discount_type = $8,
                 product_story = $9, sub_category = $10, updated_at = NOW()
             WHERE item_id = $11`,
            [
              nextPrice, nextStock, nextMinAlert, nextPoints,
              nextPackSize, nextPackPrice, nextDiscVal, nextDiscType,
              nextStory, nextSubCat, target.item_id,
            ]
          );
          dataChanged = true;
          savedNotice = `อัปเดต "${target.item_name}" สำเร็จ (ราคา ฿${nextPrice} • สต็อก ${nextStock})`;
        }
      }

      // === ACTION 4: ปรับราคา / ตั้งส่วนลดแบบกลุ่ม (ทั้งร้านหรือรายหมวด เป็นบาท หรือ เป็น %) ===
      else if (action === "BULK_PRICE_UPDATE") {
        const scope = String(p.bulk_scope || "ALL").toUpperCase();
        const subCatFilter = String(p.bulk_sub_category || "").trim();
        const mode = String(p.bulk_mode || "DISCOUNT").toUpperCase(); // DISCOUNT | INCREASE_PRICE | DECREASE_PRICE
        const unit = String(p.bulk_unit || "PERCENT").toUpperCase() === "BAHT" ? "BAHT" : "PERCENT";
        const amount = Math.max(0, Number(p.bulk_amount || 0));

        if (amount <= 0) {
          replySpeech = "รบกวนระบุจำนวนบาทหรือเปอร์เซ็นต์ที่ต้องการปรับอีกครั้งนะคะ";
        } else {
          const whereClause =
            scope === "SUB_CATEGORY" && subCatFilter
              ? `shop_id = $1 AND LOWER(COALESCE(sub_category, '')) LIKE LOWER($2)`
              : `shop_id = $1`;
          const baseParams = scope === "SUB_CATEGORY" && subCatFilter ? [shop_id, `%${subCatFilter}%`] : [shop_id];
          let affected = 0;

          if (mode === "DISCOUNT") {
            const q = await pgPool.query(
              `UPDATE shop_menu_items
               SET discount_value = $${baseParams.length + 1},
                   discount_type = $${baseParams.length + 2},
                   updated_at = NOW()
               WHERE ${whereClause}`,
              [...baseParams, amount, unit]
            );
            affected = q.rowCount;
          } else if (mode === "INCREASE_PRICE") {
            const expr =
              unit === "PERCENT"
                ? `ROUND((price * (1 + $${baseParams.length + 1}::numeric / 100))::numeric, 2)`
                : `ROUND((price + $${baseParams.length + 1}::numeric)::numeric, 2)`;
            const q = await pgPool.query(
              `UPDATE shop_menu_items SET price = ${expr}, updated_at = NOW() WHERE ${whereClause}`,
              [...baseParams, amount]
            );
            affected = q.rowCount;
          } else if (mode === "DECREASE_PRICE") {
            const expr =
              unit === "PERCENT"
                ? `GREATEST(1, ROUND((price * (1 - $${baseParams.length + 1}::numeric / 100))::numeric, 2))`
                : `GREATEST(1, ROUND((price - $${baseParams.length + 1}::numeric)::numeric, 2))`;
            const q = await pgPool.query(
              `UPDATE shop_menu_items SET price = ${expr}, updated_at = NOW() WHERE ${whereClause}`,
              [...baseParams, amount]
            );
            affected = q.rowCount;
          }

          dataChanged = affected > 0;
          savedNotice = `ปรับข้อมูลเรียบร้อย ${affected} รายการค่ะ`;
        }
      }

      res.json({
        success: true,
        reply_speech: replySpeech,
        ui_action: uiAction,
        data_changed: dataChanged,
        saved_notice: savedNotice,
        draft_state: ai.updated_draft_state || draft_state || {},
      });
    } catch (err) {
      console.error("[merchant-voice/assistant] error:", err);
      res.status(500).json({
        success: false,
        reply_speech: "ขออภัยค่ะ ระบบขัดข้องชั่วคราว ลองพูดใหม่อีกครั้งนะคะ",
      });
    }
  });

    // 7. บันทึกข้อมูลเสริมของร้านค้า (สตอรี่ร้าน, ปีที่เปิด, จุดเด่น, จำนวนโต๊ะ/โต๊ะว่าง)
  router.put("/merchant-voice/shop-extended/:shop_id", async (req, res) => {
    try {
      await ensureMerchantStudioSchema(pgPool);
      const { shop_id } = req.params;
      const {
        owner_account_id,
        story_text = "",
        years_open = null,
        shop_highlight = "",
        total_tables = 0,
        available_tables = 0,
      } = req.body || {};

      await pgPool.query(
        `UPDATE shops
         SET story_text = $1,
             years_open = $2,
             shop_highlight = $3,
             total_tables = $4,
             available_tables = $5,
             updated_at = NOW()
         WHERE shop_id = $6
           AND ($7::uuid IS NULL OR owner_account_id = $7::uuid)`,
        [
          String(story_text || "").trim() || null,
          years_open !== "" && years_open !== null ? parseInt(years_open, 10) : null,
          String(shop_highlight || "").trim() || null,
          Math.max(0, parseInt(total_tables || 0, 10)),
          Math.max(0, parseInt(available_tables || 0, 10)),
          shop_id,
          owner_account_id || null,
        ]
      );
      res.json({ success: true });
    } catch (err) {
      console.error("[shop-extended] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 8. บันทึกข้อมูลเสริมของสินค้า (บาร์โค้ด, สต็อก, ลิมิต, แต้ม, แพ็ก/เซ็ต, ส่วนลด, สตอรี่, เกรด) + จำบาร์โค้ดเข้าคลังกลาง
  router.put("/merchant-voice/product-extended", async (req, res) => {
    try {
      await ensureMerchantStudioSchema(pgPool);
      const b = req.body || {};
      const { shop_id, item_id, item_name } = b;
      if (!shop_id) return res.status(400).json({ success: false, message: "ต้องระบุ shop_id" });

      let targetItemId = item_id || null;
      if (!targetItemId && item_name) {
        const findRes = await pgPool.query(
          `SELECT item_id FROM shop_menu_items
           WHERE shop_id = $1 AND TRIM(item_name) = TRIM($2)
           ORDER BY created_at DESC LIMIT 1`,
          [shop_id, item_name]
        );
        targetItemId = findRes.rows[0]?.item_id || null;
      }
      if (!targetItemId) {
        return res.status(404).json({ success: false, message: "ไม่พบรายการสินค้าที่จะอัปเดต" });
      }

      const cleanBarcode = String(b.barcode || "").replace(/\s+/g, "").trim() || null;
      const subCat = String(b.sub_category || "").trim() || null;
      const unitName = String(b.unit_name || "ชิ้น").trim() || "ชิ้น";
      const stockQty = Math.max(0, parseInt(b.stock_qty ?? 0, 10) || 0);
      const minAlert = Math.max(0, parseInt(b.min_stock_alert ?? 5, 10) || 0);
      const rewardPts = Math.max(0, parseInt(b.reward_points ?? 0, 10) || 0);
      const packSize = Math.max(1, parseInt(b.pack_size ?? 1, 10) || 1);
      const packPrice =
        b.pack_price !== "" && b.pack_price !== null && b.pack_price !== undefined
          ? Number(b.pack_price)
          : null;
      const discVal = Math.max(0, Number(b.discount_value || 0));
      const discType = String(b.discount_type || "BAHT").toUpperCase() === "PERCENT" ? "PERCENT" : "BAHT";
      const productStory = String(b.product_story || "").trim() || null;
      const qualityGrade = String(b.quality_grade || "").trim() || null;

      await pgPool.query(
        `UPDATE shop_menu_items
         SET barcode = $1,
             sub_category = $2,
             unit_name = $3,
             stock_qty = $4,
             min_stock_alert = $5,
             reward_points = $6,
             pack_size = $7,
             pack_price = $8,
             discount_value = $9,
             discount_type = $10,
             product_story = $11,
             quality_grade = $12,
             updated_at = NOW()
         WHERE item_id = $13 AND shop_id = $14`,
        [
          cleanBarcode, subCat, unitName, stockQty, minAlert, rewardPts,
          packSize, packPrice, discVal, discType, productStory, qualityGrade,
          targetItemId, shop_id,
        ]
      );

      // เก็บบาร์โค้ดใหม่เข้าคลังกลางอัตโนมัติ ให้ร้านอื่นในระบบสแกนเจอทันที
      if (cleanBarcode && item_name) {
        await pgPool.query(
          `INSERT INTO master_barcode_catalog (
             barcode, product_name, category_name, unit_name, suggested_price, default_image_url, source
           ) VALUES ($1,$2,$3,$4,$5,$6,'BANRAO_MERCHANT')
           ON CONFLICT (barcode) DO UPDATE SET
             usage_count = COALESCE(master_barcode_catalog.usage_count, 0) + 1,
             updated_at = NOW()`,
          [
            cleanBarcode,
            String(item_name).trim().slice(0, 250),
            subCat || "สินค้าสะดวกซื้อทั่วไป",
            unitName,
            b.price ? Number(b.price) : null,
            b.image_url || null,
          ]
        ).catch(() => {});
      }

      res.json({ success: true, item_id: targetItemId });
    } catch (err) {
      console.error("[product-extended] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });


  return router;
};
