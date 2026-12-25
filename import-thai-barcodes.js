require("dotenv").config();
const https = require("https");
const { Pool } = require("pg");

// กำหนดจำนวนเป้าหมาย (ปรับเป็น 15000 หรือ 20000 ได้ตามต้องการ — โหลดทีละ 100 รายการ)
const TARGET_COUNT = Number(process.env.IMPORT_TARGET || 15000);
const PAGE_SIZE = 100;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { "User-Agent": "BanraoPOSCatalogImporter/1.0 (contact@banrao.life)" } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.setTimeout(30000, () => req.destroy(new Error("Request timeout")));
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
  console.log(`เริ่มนำเข้าสินค้าบาร์โค้ดไทยเข้า master_barcode_catalog (เป้าหมาย ${TARGET_COUNT.toLocaleString()} รายการ)...`);
  let totalInserted = 0;
  const maxPages = Math.ceil(TARGET_COUNT / PAGE_SIZE);

  for (let page = 1; page <= maxPages; page++) {
    const url =
      `https://th.openfoodfacts.org/api/v2/search?countries_tags_en=thailand` +
      `&fields=code,product_name,product_name_th,brands,categories,quantity,image_front_small_url` +
      `&page_size=${PAGE_SIZE}&page=${page}`;

    try {
      const json = await fetchJson(url);
      const products = Array.isArray(json.products) ? json.products : [];
      if (products.length === 0) {
        console.log(`จบรายการทั้งหมดที่หน้า ${page}`);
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
        totalInserted += placeholders.length;
      }

      console.log(`หน้า ${page}/${maxPages} — นำเข้าสะสม ${totalInserted.toLocaleString()} รายการ`);
      await new Promise((r) => setTimeout(r, 400)); // เว้นจังหวะสุภาพไม่ให้โดนบล็อก
    } catch (err) {
      console.error(`ข้ามหน้า ${page} ชั่วคราว:`, err.message);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  const cnt = await pool.query(`SELECT COUNT(*)::int AS total FROM master_barcode_catalog`);
  console.log(`เสร็จสมบูรณ์! คลังบาร์โค้ดกลางมีสินค้าทั้งหมด ${cnt.rows[0].total.toLocaleString()} รายการ`);
  await pool.end();
}

run();
