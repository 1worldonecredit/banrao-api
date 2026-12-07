const express = require("express");
const router = express.Router();
const { Pool } = require("pg");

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