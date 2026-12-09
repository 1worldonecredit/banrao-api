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

  const colRes = await db.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'shipper_profiles'`
  );
  const existingCols = new Set(colRes.rows.map((r) => r.column_name));

  const setClauses = ["approval_status = 'ACTIVE'"];
  const values = [];
  let idx = 1;

  if (existingCols.has("registration_fee_paid")) {
    setClauses.push("registration_fee_paid = TRUE");
  }
  if (existingCols.has("subscription_started_at")) {
    setClauses.push("subscription_started_at = COALESCE(subscription_started_at, NOW())");
  }
  if (existingCols.has("subscription_expires_at")) {
    setClauses.push(`subscription_expires_at = $${idx++}`);
    values.push(expiresIso);
  }
  if (existingCols.has("shipping_address") && shippingAddress) {
    setClauses.push(`shipping_address = $${idx++}`);
    values.push(shippingAddress);
  }
  if (existingCols.has("last_payment_method") && paymentMethod) {
    setClauses.push(`last_payment_method = $${idx++}`);
    values.push(paymentMethod);
  }
  if (existingCols.has("last_payment_slip_url") && slipUrl) {
    setClauses.push(`last_payment_slip_url = $${idx++}`);
    values.push(slipUrl);
  }

  values.push(accountId);

  const sql = `UPDATE shipper_profiles
               SET ${setClauses.join(", ")}
               WHERE account_id::text = $${idx}
               RETURNING *`;

  const res = await db.query(sql, values);
  if (!res?.rows?.length) {
    throw new Error("ไม่พบข้อมูลผู้สมัคร Shipper สำหรับอัปเดตสถานะ");
  }
  return res.rows[0];
}

async function recordCustomerWalletDebit(db, {
  walletId,
  accountId,
  amount,
  balanceBefore,
  balanceAfter,
  txRef,
  description,
  referenceId,
}) {
  await db.query(
    `INSERT INTO wallet_transactions (
      wallet_id,
      account_id,
      tx_type,
      direction,
      amount,
      balance_before,
      balance_after,
      reference_type,
      reference_id,
      description,
      note,
      status,
      tx_ref,
      created_at
    ) VALUES (
      $1, $2, 'SHIPPER_REGISTRATION', 'OUT', $3, $4, $5,
      'SHIPPER_SUBSCRIPTION', $6, $7, $7, 'COMPLETED', $8, NOW()
    )`,
    [
      walletId,
      accountId,
      amount,
      balanceBefore,
      balanceAfter,
      String(referenceId || accountId),
      description,
      txRef,
    ]
  );
}

async function recordSystemWalletIncome(db, {
  amount,
  txRef,
  accountId,
  shipperCode,
  description,
  referenceId,
}) {
  const sysWalletRes = await db.query(
    `SELECT * FROM sys_wallets WHERE wallet_code = 'RIDER_REG' FOR UPDATE`
  );
  if (!sysWalletRes.rows.length) {
    // ถ้ายังไม่มีแถว RIDER_REG ใน sys_wallets ให้สร้างอัตโนมัติ
    await db.query(
      `INSERT INTO sys_wallets (
        wallet_code, wallet_name, wallet_group, description,
        balance, total_in, total_out, is_active, created_at, updated_at
      ) VALUES (
        'RIDER_REG',
        'รายได้ลงทะเบียนคนขับรถส่งสินค้า',
        'REVENUE',
        'กระเป๋ารับรายได้ค่าสมัครและต่ออายุระบบ บ้านเรา Shipper',
        0, 0, 0, TRUE, NOW(), NOW()
      )`
    );
    const retryRes = await db.query(
      `SELECT * FROM sys_wallets WHERE wallet_code = 'RIDER_REG' FOR UPDATE`
    );
    if (!retryRes.rows.length) return;
    sysWalletRes.rows.push(retryRes.rows[0]);
  }

  const sw = sysWalletRes.rows[0];
  const beforeBal = Number(sw.balance || 0);
  const afterBal = beforeBal + Number(amount || 0);

  await db.query(
    `UPDATE sys_wallets
     SET balance = $1,
         total_in = COALESCE(total_in, 0) + $2,
         updated_at = NOW()
     WHERE sys_wallet_id = $3`,
    [afterBal, amount, sw.sys_wallet_id]
  );

  await db.query(
    `INSERT INTO sys_wallet_transactions (
      sys_wallet_id,
      wallet_code,
      tx_ref,
      direction,
      category,
      amount,
      balance_before,
      balance_after,
      reference_type,
      reference_id,
      counterparty_account_id,
      counterparty_name,
      description,
      metadata,
      created_by,
      created_at
    ) VALUES (
      $1, 'RIDER_REG', $2, 'IN', 'RIDER_REG', $3, $4, $5,
      'SHIPPER_SUBSCRIPTION', $6, $7, $8, $9, $10::jsonb, $7, NOW()
    )`,
    [
      sw.sys_wallet_id,
      txRef,
      amount,
      beforeBal,
      afterBal,
      String(referenceId || accountId),
      accountId,
      shipperCode || accountId,
      description,
      JSON.stringify({ account_id: accountId, shipper_code: shipperCode || null }),
    ]
  );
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

    const txRef = `SHP-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const txDesc = isRenewal
      ? `ต่ออายุระบบ บ้านเรา Shipper 1 ปี (${currentShipper.shipper_code || currentShipper.license_plate || ""})`
      : `ค่าสมัครและเปิดใช้งานระบบ บ้านเรา Shipper คันแรก 1 ปี (${currentShipper.shipper_code || currentShipper.license_plate || ""})`;

    let walletBalanceAfter = null;

    if (paymentMethod === "WALLET") {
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
        "UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2",
        [walletBalanceAfter, walletRow.wallet_id]
      );

      // 1) บันทึกรายการหักเงินลงประวัติกระเป๋าเงินลูกค้า (wallet_transactions)
      await recordCustomerWalletDebit(client, {
        walletId: walletRow.wallet_id,
        accountId,
        amount,
        balanceBefore: currentBal,
        balanceAfter: walletBalanceAfter,
        txRef,
        description: txDesc,
        referenceId: currentShipper.shipper_id || currentShipper.id || accountId,
      });
    }

    // 2) บันทึกรายได้เข้ากระเป๋าบริษัท RIDER_REG + สมุดบัญชีเดินสะพัดระบบ
    await recordSystemWalletIncome(client, {
      amount,
      txRef,
      accountId,
      shipperCode: currentShipper.shipper_code || null,
      description: txDesc,
      referenceId: currentShipper.shipper_id || currentShipper.id || accountId,
    });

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
      tx_ref: txRef,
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