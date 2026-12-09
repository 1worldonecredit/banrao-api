const express = require("express");
const router = express.Router();
const { Pool } = require("pg");

let fallbackPool = null;
const getPool = (req) => {
  const appPool = req?.app?.get("pgPool") || req?.app?.get("pool");
  if (appPool) return appPool;
  if (!fallbackPool) {
    fallbackPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
    });
  }
  return fallbackPool;
};
const express = require("express");
const router = express.Router();

function resolvePool(req) {
  if (req && typeof req.app?.get === "function") {
    const appPool = req.app.get("pool") || req.app.get("pgPool");
    if (appPool) return appPool;
  }
  if (req && (req.pool || req.pgPool)) {
    return req.pool || req.pgPool;
  }
  if (global && (global.pool || global.pgPool)) {
    return global.pool || global.pgPool;
  }
  throw new Error("ไม่พบการเชื่อมต่อฐานข้อมูล PostgreSQL (pool)");
}

async function safeSelectOne(db, query, params = []) {
  try {
    const res = await db.query(query, params);
    return res.rows?.[0] || null;
  } catch {
    return null;
  }
}

async function safeExists(db, queriesWithParams = []) {
  for (const [sql, params] of queriesWithParams) {
    try {
      const res = await db.query(sql, params);
      if (res && res.rowCount > 0) return true;
    } catch {
      // ลอง query ถัดไป
    }
  }
  return false;
}

// =====================================================================
// 1. ดึงข้อมูลโปรไฟล์ + สถานะชำระเงิน + อายุ 1 ปี + บทบาทธุรกิจ
// =====================================================================
router.get("/shipper/my-profile", async (req, res) => {
  try {
    const pool = resolvePool(req);
    const accountId = String(req.query?.account_id || "").trim();

    if (!accountId) {
      return res.status(400).json({
        success: false,
        message: "กรุณาระบุ account_id",
      });
    }

    const [shipper, rawSettings] = await Promise.all([
      safeSelectOne(
        pool,
        "SELECT * FROM shipper_profiles WHERE account_id::text = $1 LIMIT 1",
        [accountId]
      ),
      safeSelectOne(pool, "SELECT * FROM sys_shipper_settings LIMIT 1"),
    ]);

    const settings = rawSettings || {
      registration_fee: 3500,
      annual_renewal_fee: 500,
      expiry_alert_days: 30,
      benefit_packages_json: {},
    };

    const [hasShop, hasHotel] = await Promise.all([
      safeExists(pool, [
        [
          "SELECT 1 FROM shops WHERE owner_account_id::text = $1 AND status = 'ACTIVE' LIMIT 1",
          [accountId],
        ],
        [
          "SELECT 1 FROM shops WHERE owner_account_id::text = $1 LIMIT 1",
          [accountId],
        ],
        [
          "SELECT 1 FROM shops WHERE account_id::text = $1 LIMIT 1",
          [accountId],
        ],
      ]),
      safeExists(pool, [
        [
          "SELECT 1 FROM accommodations WHERE owner_account_id::text = $1 AND status = 'ACTIVE' LIMIT 1",
          [accountId],
        ],
        [
          "SELECT 1 FROM accommodations WHERE owner_account_id::text = $1 LIMIT 1",
          [accountId],
        ],
      ]),
    ]);

    const businessRoles = [];
    if (hasShop) businessRoles.push("SHOP_OWNER");
    if (hasHotel) businessRoles.push("HOTEL_OWNER");

    const subscription = {
      is_registered: Boolean(shipper),
      approval_status: shipper?.approval_status || null,
      is_paid: Boolean(shipper?.registration_fee_paid),
      must_pay_before_use: Boolean(
        shipper &&
          (shipper.approval_status === "APPROVED_WAITING_PAYMENT" ||
            (!shipper.registration_fee_paid &&
              shipper.approval_status !== "PENDING_REVIEW"))
      ),
      started_at: shipper?.subscription_started_at || null,
      expires_at: shipper?.subscription_expires_at || null,
      days_remaining: null,
      is_expiring_soon: false,
      is_expired: false,
    };

    if (shipper) {
      if (shipper.approval_status === "ACTIVE" && shipper.registration_fee_paid) {
        const cat = shipper.service_category || "FOOD_DELIVERY";
        if (!businessRoles.includes(cat)) {
          businessRoles.push(cat);
        }
      }

      if (shipper.subscription_expires_at) {
        const exp = new Date(shipper.subscription_expires_at);
        if (!Number.isNaN(exp.getTime())) {
          const diffMs = exp.getTime() - Date.now();
          const daysLeft = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
          const alertDays = Number(settings?.expiry_alert_days || 30);
          subscription.days_remaining = daysLeft;
          subscription.is_expired = daysLeft <= 0;
          subscription.is_expiring_soon = daysLeft > 0 && daysLeft <= alertDays;
        }
      }
    }

    const categoryKey = shipper?.service_category || "FOOD_DELIVERY";
    const pkgJson = settings?.benefit_packages_json;
    const benefitPackage =
      pkgJson && typeof pkgJson === "object" && pkgJson[categoryKey]
        ? pkgJson[categoryKey]
        : {
            title: "ชุดอุปกรณ์สมาชิก บ้านเรา Shipper (สำหรับรถ 1 คันแรก)",
            items: [
              { name: "กล่องใส่อาหารร้อน-เย็น", qty: 1, unit: "ใบ" },
              { name: "เสื้อระบบบ้านเรา", qty: 2, unit: "ตัว" },
            ],
          };

    return res.json({
      success: true,
      shipper,
      settings,
      benefit_package: benefitPackage,
      subscription,
      business_roles: businessRoles,
    });
  } catch (err) {
    console.error("GET /shipper/my-profile error:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "โหลดข้อมูลสมาชิกไม่สำเร็จ",
    });
  }
});

// =====================================================================
// 2. ชำระค่าสมัครคันแรก / ต่ออายุ 1 ปี (รองรับ WALLET และโอนเงินแนบสลิป)
// =====================================================================
router.post("/shipper/pay-registration", async (req, res) => {
  const pool = resolvePool(req);
  const client = await pool.connect();

  try {
    const body = req.body || {};
    const accountId = String(body.account_id || "").trim();
    const paymentMethod = String(
      body.payment_method || body.payment_channel || "WALLET"
    )
      .trim()
      .toUpperCase();
    const shippingAddress = String(
      body.shipping_address || body.equipment_shipping_address || ""
    ).trim();
    const slipUrl = String(
      body.slip_url || body.payment_slip_url || ""
    ).trim();
    const isRenewal = Boolean(body.is_renewal);

    if (!accountId) {
      await client.query("ROLLBACK").catch(() => {});
      return res.status(400).json({
        success: false,
        message: "กรุณาระบุ account_id",
      });
    }

    await client.query("BEGIN");

    const { rows: shipperRows } = await client.query(
      "SELECT * FROM shipper_profiles WHERE account_id::text = $1 FOR UPDATE",
      [accountId]
    );

    if (!shipperRows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        success: false,
        message: "ไม่พบข้อมูลผู้สมัคร Shipper",
      });
    }

    const currentShipper = shipperRows[0];

    const settingsRes = await client.query(
      "SELECT * FROM sys_shipper_settings LIMIT 1"
    );
    const settings = settingsRes.rows?.[0] || {};

    const amount = isRenewal
      ? Number(settings.annual_renewal_fee || 500)
      : Number(settings.registration_fee || 3500);

    let walletBalanceAfter = null;

    if (paymentMethod === "WALLET") {
      // TODO [ADJUST_COLUMN]: ปรับชื่อตาราง/คอลัมน์กระเป๋าเงินให้ตรงกับฐานข้อมูลจริงของระบบบ้านเรา
      const walletRes = await client.query(
        "SELECT * FROM wallets WHERE account_id::text = $1 FOR UPDATE",
        [accountId]
      );

      if (!walletRes.rows.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          success: false,
          message: "ไม่พบกระเป๋าเงินในระบบ",
        });
      }

      const walletRow = walletRes.rows[0];
      const currentBal = Number(walletRow.balance || 0);

      if (currentBal < amount) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          success: false,
          message: `ยอดเงินในกระเป๋าไม่เพียงพอ (คงเหลือ ฿${currentBal.toLocaleString()} / ต้องชำระ ฿${amount.toLocaleString()})`,
        });
      }

      walletBalanceAfter = currentBal - amount;
      await client.query(
        "UPDATE wallets SET balance = $1 WHERE account_id::text = $2",
        [walletBalanceAfter, accountId]
      );
    }

    const now = new Date();
    const existingExp = currentShipper.subscription_expires_at
      ? new Date(currentShipper.subscription_expires_at)
      : null;

    const baseDate =
      isRenewal && existingExp && !Number.isNaN(existingExp.getTime()) && existingExp > now
        ? existingExp
        : now;

    const expiresAt = new Date(baseDate.getTime());
    expiresAt.setFullYear(expiresAt.getFullYear() + 1);

    const { rows: updatedRows } = await client.query(
      `UPDATE shipper_profiles
       SET approval_status = 'ACTIVE',
           registration_fee_paid = TRUE,
           subscription_started_at = COALESCE(subscription_started_at, NOW()),
           subscription_expires_at = $1,
           shipping_address = COALESCE(NULLIF($2, ''), shipping_address),
           last_payment_method = $3,
           last_payment_slip_url = COALESCE(NULLIF($4, ''), last_payment_slip_url)
       WHERE account_id::text = $5
       RETURNING *`,
      [expiresAt.toISOString(), shippingAddress, paymentMethod, slipUrl, accountId]
    );

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: isRenewal
        ? "ต่ออายุการใช้งานระบบ บ้านเรา Shipper อีก 1 ปีเรียบร้อยแล้ว"
        : "ชำระค่าบริการสำหรับรถคันแรกสำเร็จ เปิดใช้งานระบบ บ้านเรา Shipper 1 ปีเรียบร้อยแล้ว",
      shipper: updatedRows[0],
      amount_paid: amount,
      wallet_balance: walletBalanceAfter,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("POST /shipper/pay-registration error:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "ดำเนินการชำระเงินไม่สำเร็จ",
    });
  } finally {
    client.release();
  }
});

// =====================================================================
// 3. Admin อัปเดตรายการของแถม / ชุดอุปกรณ์ตามประเภทรถ
// =====================================================================
router.put("/admin/shipper/benefit-packages", async (req, res) => {
  try {
    const pool = resolvePool(req);
    const { benefit_packages_json } = req.body || {};

    if (!benefit_packages_json || typeof benefit_packages_json !== "object") {
      return res.status(400).json({
        success: false,
        message: "ข้อมูลชุดอุปกรณ์ไม่ถูกต้อง",
      });
    }

    const { rows } = await pool.query(
      `UPDATE sys_shipper_settings
       SET benefit_packages_json = $1::jsonb
       RETURNING *`,
      [JSON.stringify(benefit_packages_json)]
    );

    return res.json({
      success: true,
      settings: rows?.[0] || { benefit_packages_json },
    });
  } catch (err) {
    console.error("PUT /admin/shipper/benefit-packages error:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "บันทึกชุดอุปกรณ์ไม่สำเร็จ",
    });
  }
});

module.exports = router;

// 2. ชำระค่าสมัคร / ต่ออายุสำหรับรถคันที่ลงทะเบียน 1 คันแรก (Wallet หรือ โอนเงิน)
router.post("/shipper/pay-registration", async (req, res) => {
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    const {
      account_id,
      payment_channel = "WALLET",
      shipping_address = "",
      equipment_shipping_address = "",
      payment_slip_url = "",
      is_renewal = false,
    } = req.body || {};

    const finalShippingAddress = String(shipping_address || equipment_shipping_address || "").trim();

    if (!account_id) {
      return res.status(400).json({ success: false, message: "ไม่พบข้อมูลบัญชีผู้สมัคร" });
    }

    await client.query("BEGIN");

    const spRes = await client.query(
      `SELECT * FROM shipper_profiles WHERE account_id = $1 FOR UPDATE`,
      [account_id]
    );
    const sp = spRes.rows[0];
    if (!sp) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "ไม่พบใบสมัคร Shipper" });
    }

    if (sp.approval_status === "PENDING_REVIEW") {
      await client.query("ROLLBACK");
      return res.status(400).json({
        success: false,
        message: "เอกสารถูกส่งตรวจอยู่ กรุณารอเจ้าหน้าที่อนุมัติก่อนชำระเงิน",
      });
    }

    const stRes = await client.query(`SELECT * FROM sys_shipper_settings ORDER BY id ASC LIMIT 1`);
    const st = stRes.rows[0] || { registration_fee: 3500, annual_renewal_fee: 500 };
    const amount = Number(is_renewal ? st.annual_renewal_fee || 500 : st.registration_fee || 3500);
    const txRef = `SHP-REG-${sp.shipper_code}-${Date.now().toString().slice(-4)}`;
    let walletBalanceAfter = null;

    if (payment_channel === "WALLET") {
      const wRes = await client.query(
        `SELECT wallet_id, balance FROM wallets
         WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
         ORDER BY CASE WHEN owner_type IN ('PERSONAL','USER','CITIZEN') THEN 0 ELSE 1 END, created_at ASC
         LIMIT 1 FOR UPDATE`,
        [account_id]
      );
      if (wRes.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message: "ไม่พบกระเป๋า Banrao Wallet" });
      }
      const wallet = wRes.rows[0];
      const balBefore = Number(wallet.balance || 0);
      if (balBefore < amount) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          success: false,
          message: `ยอดเงินใน Banrao Wallet ไม่เพียงพอ (ต้องการ ฿${amount.toLocaleString()} คงเหลือ ฿${balBefore.toLocaleString()})`,
        });
      }

      walletBalanceAfter = Number((balBefore - amount).toFixed(2));
      await client.query(
        `UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2`,
        [walletBalanceAfter, wallet.wallet_id]
      );
      await client.query(
        `INSERT INTO wallet_transactions (
            wallet_id, account_id, tx_ref, tx_type, direction,
            amount, balance_before, balance_after,
            reference_type, reference_id, counterparty_name, description, status, created_by
         ) VALUES ($1,$2,$3,'SHIPPER_REGISTRATION','OUT',$4,$5,$6,'SHIPPER',$7,'ระบบบ้านเรา Shipper',$8,'COMPLETED',$2)`,
        [
          wallet.wallet_id,
          String(account_id),
          txRef,
          amount,
          balBefore,
          walletBalanceAfter,
          String(sp.shipper_id),
          `ชำระค่าสมัครบ้านเรา Shipper (${sp.shipper_code}) สำหรับรถคันแรกพร้อมชุดอุปกรณ์`,
        ]
      );
    } else if (payment_channel === "BANK_TRANSFER") {
      if (!payment_slip_url) {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message: "กรุณาแนบรูปสลิปการโอนเงินก่อนยืนยัน" });
      }
    }

    const updatedRes = await client.query(
      `UPDATE shipper_profiles
       SET registration_fee_paid = TRUE,
           registration_paid_at = NOW(),
           registration_tx_ref = $1,
           approval_status = 'ACTIVE',
           payment_channel = $2,
           payment_slip_url = COALESCE(NULLIF($3, ''), payment_slip_url),
           equipment_shipping_address = COALESCE(NULLIF($4, ''), equipment_shipping_address),
           system_expiry_date = ((NOW() AT TIME ZONE 'Asia/Bangkok')::date + INTERVAL '1 year')::date,
           subscription_started_at = NOW(),
           subscription_expires_at = CASE
             WHEN subscription_expires_at IS NOT NULL AND subscription_expires_at > NOW()
               THEN subscription_expires_at + INTERVAL '1 year'
             ELSE NOW() + INTERVAL '1 year'
           END,
           updated_at = NOW()
       WHERE account_id = $5
       RETURNING *`,
      [txRef, payment_channel, payment_slip_url, finalShippingAddress, account_id]
    );

    await client.query(
      `INSERT INTO shipper_vehicles (
        shipper_id, owner_account_id, vehicle_type, vehicle_brand,
        license_plate, license_plate_province,
        tax_expiry_date, prb_expiry_date,
        assignment_mode, driver_account_id, driver_citizen_id, driver_full_name,
        driver_phone, driver_avatar_url, driver_license_type, driver_license_expiry_date,
        approval_status
      )
      SELECT $1, $2, $3, $4, $5, $6, $7, $8, 'OWNER', $2, $9, $10, $11, $12, $13, $14, 'ACTIVE'
      WHERE NOT EXISTS (
        SELECT 1 FROM shipper_vehicles WHERE owner_account_id = $2 AND license_plate = $5
      )`,
      [
        sp.shipper_id,
        String(account_id),
        sp.vehicle_type,
        sp.vehicle_brand,
        sp.license_plate,
        sp.license_plate_province || "",
        sp.tax_expiry_date || null,
        sp.prb_expiry_date || null,
        sp.citizen_id,
        sp.full_name,
        sp.phone || "",
        sp.avatar_url || null,
        sp.license_type || null,
        sp.license_expiry_date || null,
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "ชำระค่าบริการสำหรับรถคันแรกสำเร็จ เปิดใช้งานระบบ บ้านเรา Shipper 1 ปีเรียบร้อยแล้ว",
      shipper: updatedRes.rows[0],
      amount_paid: amount,
      wallet_balance: walletBalanceAfter,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("POST /shipper/pay-registration error:", err);
    res.status(500).json({ success: false, message: err.message || "ดำเนินการชำระเงินไม่สำเร็จ" });
  } finally {
    client.release();
  }
});

// 3. Admin อัปเดตรายการของแถม/ชุดอุปกรณ์ตามประเภทรถ
router.put("/admin/shipper/benefit-packages", async (req, res) => {
  try {
    const pool = getPool(req);
    const { benefit_packages_json } = req.body || {};
    if (!benefit_packages_json || typeof benefit_packages_json !== "object") {
      return res.status(400).json({ success: false, message: "ข้อมูลชุดอุปกรณ์ไม่ถูกต้อง" });
    }
    const { rows } = await pool.query(
      `UPDATE sys_shipper_settings
       SET benefit_packages_json = $1::jsonb, updated_at = NOW()
       RETURNING *`,
      [JSON.stringify(benefit_packages_json)]
    );
    res.json({ success: true, settings: rows[0] });
  } catch (err) {
    console.error("PUT /admin/shipper/benefit-packages error:", err);
    res.status(500).json({ success: false, message: "บันทึกชุดอุปกรณ์ไม่สำเร็จ" });
  }
});

module.exports = router;