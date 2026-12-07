const express = require("express");
const router = express.Router();
const { Pool } = require("pg");

// สร้าง Pool สำรองจาก DATABASE_URL อัตโนมัติ กรณี server.js ไม่ได้ส่ง pgPool มา
let fallbackPool = null;
const getPool = (req) => {
  const appPool = req.app.get("pgPool") || req.app.get("pool");
  if (appPool) return appPool;
  if (!fallbackPool) {
    fallbackPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
    });
  }
  return fallbackPool;
};

// 1. ดึงหมวดหมู่สินค้าตามประเภทร้าน (ถ้าไม่พบตามประเภทร้าน ให้ดึงทั้งหมดมาแสดงแทน)
router.get("/product-categories", async (req, res) => {
  try {
    const pool = getPool(req);
    const { shop_type_id } = req.query;
    let rows = [];

    if (shop_type_id && !isNaN(Number(shop_type_id))) {
      const result = await pool.query(
        `SELECT category_id, shop_type_id, name_th, sort_order
         FROM master_product_categories
         WHERE is_active = true AND shop_type_id = $1
         ORDER BY sort_order ASC, category_id ASC`,
        [Number(shop_type_id)]
      );
      rows = result.rows;
    }

    if (rows.length === 0) {
      const allRes = await pool.query(
        `SELECT category_id, shop_type_id, name_th, sort_order
         FROM master_product_categories
         WHERE is_active = true
         ORDER BY shop_type_id ASC, sort_order ASC, category_id ASC`
      );
      rows = allRes.rows;
    }

    res.json({ success: true, items: rows });
  } catch (err) {
    console.error("GET /product-categories error:", err);
    res.status(500).json({ success: false, message: "โหลดหมวดหมู่สินค้าไม่สำเร็จ" });
  }
});

// 2. ปักตะกร้าสินค้าลงโปรไฟล์ของนักรีวิว (แยกชัดเจนว่าของร้านไหน)
router.post("/affiliate/pins", async (req, res) => {
  try {
    const pool = getPool(req);
    const { promoter_account_id, shop_id, product_id } = req.body;
    if (!promoter_account_id || !shop_id || !product_id) {
      return res.status(400).json({ success: false, message: "ข้อมูลไม่ครบถ้วน" });
    }

    const { rows } = await pool.query(
      `INSERT INTO affiliate_pins (promoter_account_id, shop_id, product_id, is_active)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (promoter_account_id, product_id)
       DO UPDATE SET is_active = true, shop_id = EXCLUDED.shop_id
       RETURNING *`,
      [promoter_account_id, shop_id, String(product_id)]
    );

    res.json({ success: true, pin: rows[0] });
  } catch (err) {
    console.error("POST /affiliate/pins error:", err);
    res.status(500).json({ success: false, message: "ปักตะกร้าไม่สำเร็จ" });
  }
});

// 3. ยกเลิกปักตะกร้า (ปิดสถานะ is_active = false ไม่ลบข้อมูลจริง)
router.delete("/affiliate/pins/:product_id", async (req, res) => {
  try {
    const pool = getPool(req);
    const { product_id } = req.params;
    const { account_id } = req.query;
    if (!account_id) {
      return res.status(400).json({ success: false, message: "ไม่พบ account_id" });
    }

    await pool.query(
      `UPDATE affiliate_pins
       SET is_active = false
       WHERE promoter_account_id = $1 AND product_id = $2`,
      [account_id, String(product_id)]
    );

    res.json({ success: true });
  } catch (err) {
    console.error("DELETE /affiliate/pins error:", err);
    res.status(500).json({ success: false, message: "ยกเลิกปักตะกร้าไม่สำเร็จ" });
  }
});

// 4. ดึงรายการตะกร้าที่ปักไว้ (ตรงกับคอลัมน์ item_id และ item_name ใน shop_menu_items)
router.get("/affiliate/pins", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id } = req.query;
    if (!account_id) {
      return res.status(400).json({ success: false, message: "ไม่พบ account_id" });
    }

    const { rows } = await pool.query(
      `SELECT
          ap.pin_id,
          ap.promoter_account_id,
          ap.shop_id,
          ap.product_id,
          ap.created_at AS pinned_at,
          s.shop_name,
          s.cover_image_url AS shop_cover_url,
          m.item_name AS product_name,
          m.price,
          m.image_url AS product_image_url,
          m.marketing_fee,
          m.marketing_fee_type,
          m.promo_type,
          m.promo_min_spend,
          m.promo_start_at,
          m.promo_end_at
       FROM affiliate_pins ap
       JOIN shops s ON s.shop_id = ap.shop_id
       JOIN shop_menu_items m ON m.item_id::text = ap.product_id
       WHERE ap.promoter_account_id = $1 AND ap.is_active = true
       ORDER BY ap.created_at DESC`,
      [account_id]
    );

    res.json({ success: true, items: rows });
  } catch (err) {
    console.error("GET /affiliate/pins error:", err);
    res.status(500).json({ success: false, message: "โหลดรายการตะกร้าที่ปักไว้ไม่สำเร็จ" });
  }
});

// 5. ผูกตะกร้าสินค้าเข้ากับ Video / Story ตอนโพสต์
router.post("/affiliate/video-pins", async (req, res) => {
  try {
    const pool = getPool(req);
    const { story_or_video_id, promoter_account_id, shop_id, product_id } = req.body;
    if (!story_or_video_id || !promoter_account_id || !shop_id || !product_id) {
      return res.status(400).json({ success: false, message: "ข้อมูลผูกตะกร้าวิดีโอไม่ครบ" });
    }

    const { rows } = await pool.query(
      `INSERT INTO video_product_pins (story_or_video_id, promoter_account_id, shop_id, product_id)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [String(story_or_video_id), promoter_account_id, shop_id, String(product_id)]
    );

    res.json({ success: true, item: rows[0] });
  } catch (err) {
    console.error("POST /affiliate/video-pins error:", err);
    res.status(500).json({ success: false, message: "ผูกตะกร้ากับวิดีโอไม่สำเร็จ" });
  }
});

// 6. ดึงสรุปยอดค่าคอมมิชชั่นของนักรีวิว
router.get("/affiliate/summary", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id } = req.query;
    if (!account_id) {
      return res.status(400).json({ success: false, message: "ไม่พบ account_id" });
    }

    const { rows } = await pool.query(
      `SELECT
          COALESCE(SUM(CASE WHEN status = 'PENDING' THEN commission_amount ELSE 0 END), 0) AS pending_amount,
          COALESCE(SUM(CASE WHEN status = 'PAID_TO_WALLET' THEN commission_amount ELSE 0 END), 0) AS paid_amount,
          COUNT(*) FILTER (WHERE status = 'PENDING') AS pending_count
       FROM affiliate_commissions
       WHERE promoter_account_id = $1`,
      [account_id]
    );

    res.json({ success: true, summary: rows[0] });
  } catch (err) {
    console.error("GET /affiliate/summary error:", err);
    res.status(500).json({ success: false, message: "โหลดสรุปค่าคอมมิชชั่นไม่สำเร็จ" });
  }
});

// 7. ดึงประวัติค่าคอมมิชชั่นของนักรีวิว (ใช้ใน FinancialSummaryPanel วัน/เดือน/ปี ไทย)
router.get("/affiliate/commissions", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id } = req.query;
    if (!account_id) {
      return res.status(400).json({ success: false, message: "ไม่พบ account_id" });
    }

    const { rows } = await pool.query(
      `SELECT
          ac.commission_id,
          ac.order_id,
          ac.shop_id,
          ac.product_id,
          ac.commission_amount,
          ac.status,
          ac.created_at,
          ac.paid_at,
          s.shop_name,
          m.item_name AS product_name
       FROM affiliate_commissions ac
       LEFT JOIN shops s ON s.shop_id = ac.shop_id
       LEFT JOIN shop_menu_items m ON m.item_id::text = ac.product_id
       WHERE ac.promoter_account_id = $1
       ORDER BY ac.created_at DESC`,
      [account_id]
    );

    res.json({ success: true, items: rows });
  } catch (err) {
    console.error("GET /affiliate/commissions error:", err);
    res.status(500).json({ success: false, message: "โหลดประวัติค่าคอมมิชชั่นไม่สำเร็จ" });
  }
});

module.exports = router;