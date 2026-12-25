require("dotenv").config();
const https = require("https");
const { Pool } = require("pg");

const START_PAGE = Number(process.env.START_PAGE || 1);
const TARGET_COUNT = Number(process.env.IMPORT_TARGET || 15000);
const PAGE_SIZE = 100;
const REQUEST_DELAY_MS = 6500; // 6.5 วินาที/ครั้ง เพื่อให้ไม่เกินลิมิต 10 req/min ของ Open Food Facts

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fetchJsonSafe(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": "BanraoPOSCatalogImporter/1.0 (https://banrao.life)",
          Accept: "application/json",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode === 429 || res.statusCode === 503 || res.statusCode === 502) {
            return reject(new Error(`RATE_LIMIT_${res.statusCode}`));
          }
          if (raw.trim().startsWith("<")) {
            return reject(new Error(`HTML_RESPONSE_${res.statusCode}`));
          }
          try {
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.setTimeout(35000, () => req.destroy(new Error("Request timeout")));
    req.on("error", reject);
  });
}

function mapThaiCategory(rawCats = "") {
  const s = String(rawCats).toLowerCase();
  if (/(beverage|drink|water|tea|coffee|soda|juice|milk|เครื่องดื่ม|น้ำ|ชา|กาแฟ|นม)/.test(s)) return "เครื่องดื่มและนม";
  if (/(snack|chip|cracker|biscuit|cookie|candy|chocolate|ขนม|ช็อกโกแลต)/.test(s)) return "ขนมขบเคี้ยว";
  if (/(noodle|instant|rice|canned|บะหมี่|มาม่า|กระป๋อง|ข้าว)/.test(s)) return "อาหารแห้งและอาหารกระป๋อง";
  if (/(sauce|seasoning|oil|sugar|salt|ซอส|น้ำปลา|เครื่องปรุง|น้ำมัน)/.test(s)) return "เครื่องปรุงรส";
  if (/(meat|pork|chicken|beef|fish|seafood|เนื้อ|หมู|ไก่|ปลา)/.test(s)) return "เนื้อสดและอาหารทะเล";
  if (/(vegetable|fruit|ผัก|ผลไม้)/.test(s)) return "ผักสดและผลไม้";
  if (/(frozen|sausage|ham|แปรรูป|ไส้กรอก|แช่แข็ง)/.test(s)) return "อาหารแปรรูปและแช่แข็ง";
  if (/(soap|shampoo|cosmetic|toothpaste|สบู่|แชมพู|เครื่องสำอาง)/.test(s)) return "ของใช้ส่วนตัวและเครื่องสำอาง";
  return "สินค้าสะดวกซื้อทั่วไป";
}

function parseWeightGrams(qtyStr = "") {
  const m = String(qtyStr || "").match(/(\d+(?:\.\d+)?)\s*(kg|g|ml|l|กิโล|กรัม|มล|ลิตร)/i);
  if (!m) return null;
  const val = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === "kg" || unit === "l" || unit === "กิโล" || unit === "ลิตร") return Math.round(val * 1000);
  return Math.round(val);
}

async function run() {
  const maxPages = Math.ceil(TARGET_COUNT / PAGE_SIZE);
  console.log(
    `เริ่มนำเข้าสินค้าบาร์โค้ดไทย (เริ่มหน้า ${START_PAGE} ถึง ${maxPages} • หน่วง ${REQUEST_DELAY_MS / 1000} วิ/หน้า)...`
  );
  let totalProcessed = 0;

  for (let page = START_PAGE; page <= maxPages; page++) {
    const url =
      `https://world.openfoodfacts.org/api/v2/search?countries_tags_en=thailand` +
      `&sort_by=unique_scans_n` +
      `&fields=code,product_name,product_name_th,brands,categories,quantity,image_front_small_url` +
      `&page_size=${PAGE_SIZE}&page=${page}`;

    let json = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        json = await fetchJsonSafe(url);
        break;
      } catch (err) {
        const waitSec = attempt * 12;
        console.warn(`หน้า ${page} ชนลิมิต/ไม่ตอบสนอง (${err.message}) — พัก ${waitSec} วิ แล้วลองใหม่ (ครั้งที่ ${attempt}/4)...`);
        await sleep(waitSec * 1000);
      }
    }

    if (!json) {
      console.error(`ข้ามหน้า ${page} หลังลองครบ 4 ครั้ง (ค่อยกลับมารันต่อด้วย START_PAGE=${page} ได้)`);
      continue;
    }

    const products = Array.isArray(json.products) ? json.products : [];
    if (products.length === 0) {
      console.log(`จบรายการทั้งหมดในฐานข้อมูลไทยที่หน้า ${page}`);
      break;
    }

    const values = [];
    const placeholders = [];
    let idx = 1;

    for (const p of products) {
      const barcode = String(p.code || "").replace(/\D/g, "").trim();
      const name = String(p.product_name_th || p.product_name || "").trim();
      if (!barcode || barcode.length < 8 || !name) continue;

      const brand = String(p.brands || "").split(",")[0].trim().slice(0, 140);
      const category = mapThaiCategory(p.categories || name);
      const weight = parseWeightGrams(p.quantity);
      const img = p.image_front_small_url || null;
      const desc = p.quantity ? `ขนาด/ปริมาณ ${p.quantity}` : null;

      placeholders.push(`($${idx++},$${idx++},$${idx++},$${idx++},$${idx++},$${idx++},$${idx++},'OPENFOODFACTS_TH')`);
      values.push(barcode.slice(0, 80), name.slice(0, 250), brand || null, category, weight, img, desc);
    }

    if (placeholders.length > 0) {
      await pool.query(
        `INSERT INTO master_barcode_catalog (
           barcode, product_name, brand, category_name, weight_grams, default_image_url, description, source
         ) VALUES ${placeholders.join(",")}
         ON CONFLICT (barcode) DO UPDATE SET
           product_name = COALESCE(NULLIF(EXCLUDED.product_name, ''), master_barcode_catalog.product_name),
           brand = COALESCE(EXCLUDED.brand, master_barcode_catalog.brand),
           default_image_url = COALESCE(EXCLUDED.default_image_url, master_barcode_catalog.default_image_url),
           updated_at = NOW()`,
        values
      );
      totalProcessed += placeholders.length;
    }

    console.log(`หน้า ${page}/${maxPages} — นำเข้ารอบนี้ ${placeholders.length} รายการ (สะสม ${totalProcessed.toLocaleString()})`);
    await sleep(REQUEST_DELAY_MS);
  }

  const cnt = await pool.query(`SELECT COUNT(*)::int AS total FROM master_barcode_catalog`);
  console.log(`เสร็จสมบูรณ์! คลังบาร์โค้ดกลางมีสินค้าทั้งหมด ${cnt.rows[0].total.toLocaleString()} รายการ`);
  await pool.end();
}

run();
