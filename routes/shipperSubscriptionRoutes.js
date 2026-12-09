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
async function updateShipperSubscriptionAfterPayment(db, params) {
  const {
    accountId,
    expiresIso,
    shippingAddress,
    paymentMethod,
    slipUrl,
  } = params;

  const updateCandidates = [
    {
      sql: `UPDATE shipper_profiles
            SET approval_status = 'ACTIVE',
                registration_fee_paid = TRUE,
                subscription_started_at = COALESCE(subscription_started_at, NOW()),
                subscription_expires_at = $1,
                shipping_address = COALESCE(NULLIF($2, ''), shipping_address),
                last_payment_method = $3,
                last_payment_slip_url = COALESCE(NULLIF($4, ''), last_payment_slip_url)
            WHERE account_id::text = $5
            RETURNING *`,
      values: [expiresIso, shippingAddress, paymentMethod, slipUrl, accountId],
    },
    {
      sql: `UPDATE shipper_profiles
            SET approval_status = 'ACTIVE',
                registration_fee_paid = TRUE,
                subscription_started_at = COALESCE(subscription_started_at, NOW()),
                subscription_expires_at = $1
            WHERE account_id::text = $2
            RETURNING *`,
      values: [expiresIso, accountId],
    },
    {
      sql: `UPDATE shipper_profiles
            SET approval_status = 'ACTIVE',
                registration_fee_paid = TRUE
            WHERE account_id::text = $1
            RETURNING *`,
      values: [accountId],
    },
    {
      sql: `UPDATE shipper_profiles
            SET approval_status = 'ACTIVE'
            WHERE account_id::text = $1
            RETURNING *`,
      values: [accountId],
    },
  ];

  let lastErr = null;
  for (const candidate of updateCandidates) {
    try {
      const res = await db.query(candidate.sql, candidate.values);
      if (res?.rows?.length) return res.rows[0];
    } catch (err) {
      lastErr = err;
      // code '42703' = undefined_column ใน PostgreSQL ให้ลองชุดคอลัมน์ถัดไป
      if (err?.code === "42703") continue;
      throw err;
    }
  }

  throw lastErr || new Error("ไม่สามารถอัปเดตสถานะผู้สมัคร Shipper ได้");
}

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
      isRenewal &&
      existingExp &&
      !Number.isNaN(existingExp.getTime()) &&
      existingExp > now
        ? existingExp
        : now;

    const expiresAt = new Date(baseDate.getTime());
    expiresAt.setFullYear(expiresAt.getFullYear() + 1);

    const updatedShipper = await updateShipperSubscriptionAfterPayment(client, {
      accountId,
      expiresIso: expiresAt.toISOString(),
      shippingAddress,
      paymentMethod,
      slipUrl,
    });

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: isRenewal
        ? "ต่ออายุการใช้งานระบบ บ้านเรา Shipper อีก 1 ปีเรียบร้อยแล้ว"
        : "ชำระค่าบริการสำหรับรถคันแรกสำเร็จ เปิดใช้งานระบบ บ้านเรา Shipper 1 ปีเรียบร้อยแล้ว",
      shipper: updatedShipper,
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