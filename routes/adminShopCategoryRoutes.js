const express = require("express");

module.exports = function createAdminShopCategoryRoutes(pgPool) {
  const router = express.Router();

  // สร้างตารางประเภทสินค้าอัตโนมัติ (ปลอดภัย ไม่กระทบข้อมูลเดิม)
  const ensureTables = async () => {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS product_categories (
        category_id SERIAL PRIMARY KEY,
        shop_type_id INT NOT NULL,
        name_th VARCHAR(150) NOT NULL,
        sort_order INT DEFAULT 0,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
  };
  ensureTables().catch((err) => console.error("Ensure product_categories error:", err));

  // =========================================================================
  // 1. จัดการประเภทร้านค้า (master_shop_types)
  // =========================================================================
  router.get("/api/admin/shop-types", async (req, res) => {
    try {
      const result = await pgPool.query(`
        SELECT shop_type_id, code, name_th, name_en, icon,
               COALESCE(sort_order, 0) AS sort_order,
               COALESCE(is_active, true) AS is_active
        FROM master_shop_types
        ORDER BY COALESCE(sort_order, 0) ASC, shop_type_id ASC
      `);
      res.json({ success: true, items: result.rows });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.post("/api/admin/shop-types", async (req, res) => {
    const { name_th, name_en = "", icon = "Store", sort_order = 0 } = req.body || {};
    if (!String(name_th || "").trim()) {
      return res.status(400).json({ success: false, message: "กรุณาระบุชื่อประเภทร้านค้า" });
    }
    const autoCode = `SHOP_${Date.now()}`;
    try {
      const result = await pgPool.query(
        `INSERT INTO master_shop_types (code, name_th, name_en, icon, sort_order, is_active)
         VALUES ($1, $2, $3, $4, $5, true)
         RETURNING *`,
        [autoCode, String(name_th).trim(), String(name_en || "").trim(), icon, Number(sort_order) || 0]
      );
      res.json({ success: true, item: result.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.put("/api/admin/shop-types/:id", async (req, res) => {
    const { name_th, sort_order = 0 } = req.body || {};
    if (!String(name_th || "").trim()) {
      return res.status(400).json({ success: false, message: "กรุณาระบุชื่อประเภทร้านค้า" });
    }
    try {
      const result = await pgPool.query(
        `UPDATE master_shop_types
         SET name_th = $1, sort_order = $2
         WHERE shop_type_id = $3
         RETURNING *`,
        [String(name_th).trim(), Number(sort_order) || 0, req.params.id]
      );
      res.json({ success: true, item: result.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.patch("/api/admin/shop-types/:id/toggle", async (req, res) => {
    try {
      const result = await pgPool.query(
        `UPDATE master_shop_types
         SET is_active = NOT COALESCE(is_active, true)
         WHERE shop_type_id = $1
         RETURNING *`,
        [req.params.id]
      );
      res.json({ success: true, item: result.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // =========================================================================
  // 2. จัดการประเภทสินค้าตามประเภทร้านค้า (product_categories)
  // =========================================================================
  router.get("/api/admin/product-categories", async (req, res) => {
    const shopTypeId = req.query.shop_type_id;
    try {
      const params = [];
      let where = "";
      if (shopTypeId) {
        params.push(shopTypeId);
        where = "WHERE shop_type_id = $1";
      }
      const result = await pgPool.query(
        `SELECT category_id, shop_type_id, name_th,
                COALESCE(sort_order, 0) AS sort_order,
                COALESCE(is_active, true) AS is_active
         FROM product_categories
         ${where}
         ORDER BY COALESCE(sort_order, 0) ASC, category_id ASC`,
        params
      );
      res.json({ success: true, items: result.rows });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.post("/api/admin/product-categories", async (req, res) => {
    const { shop_type_id, name_th, sort_order = 0 } = req.body || {};
    if (!shop_type_id || !String(name_th || "").trim()) {
      return res.status(400).json({ success: false, message: "กรุณาเลือกประเภทร้านค้าและระบุชื่อประเภทสินค้า" });
    }
    try {
      const result = await pgPool.query(
        `INSERT INTO product_categories (shop_type_id, name_th, sort_order, is_active)
         VALUES ($1, $2, $3, true)
         RETURNING *`,
        [Number(shop_type_id), String(name_th).trim(), Number(sort_order) || 0]
      );
      res.json({ success: true, item: result.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.put("/api/admin/product-categories/:id", async (req, res) => {
    const { name_th, sort_order = 0 } = req.body || {};
    if (!String(name_th || "").trim()) {
      return res.status(400).json({ success: false, message: "กรุณาระบุชื่อประเภทสินค้า" });
    }
    try {
      const result = await pgPool.query(
        `UPDATE product_categories
         SET name_th = $1, sort_order = $2
         WHERE category_id = $3
         RETURNING *`,
        [String(name_th).trim(), Number(sort_order) || 0, req.params.id]
      );
      res.json({ success: true, item: result.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.patch("/api/admin/product-categories/:id/toggle", async (req, res) => {
    try {
      const result = await pgPool.query(
        `UPDATE product_categories
         SET is_active = NOT COALESCE(is_active, true)
         WHERE category_id = $1
         RETURNING *`,
        [req.params.id]
      );
      res.json({ success: true, item: result.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  return router;
};
