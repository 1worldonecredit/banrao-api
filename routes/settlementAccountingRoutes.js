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

// ===== ยูทิลิตี้วันที่ไทย (Asia/Bangkok พ.ศ.) และตัวอักษรบาทไทย =====
function getThaiTodayYMD() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
}

function formatThaiBuddhistDate(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const THAI_MONTHS = [
    "มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน",
    "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม",
  ];
  return `${Number(map.day)} ${THAI_MONTHS[Number(map.month) - 1]} พ.ศ. ${Number(map.year) + 543}`;
}

function getThaiDocDateCode(ymd) {
  const [y, m, d] = (ymd || getThaiTodayYMD()).split("-");
  return `${Number(y) + 543}${m}${d}`;
}

function numberToThaiBahtText(amount) {
  const num = Number(amount || 0);
  if (isNaN(num) || num === 0) return "ศูนย์บาทถ้วน";

  const digits = ["", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"];
  const positions = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];

  const readUnderMillion = (str) => {
    const clean = str.replace(/^0+/, "");
    if (!clean) return "";
    let out = "";
    const len = clean.length;
    for (let i = 0; i < len; i++) {
      const d = Number(clean[i]);
      const pos = len - i - 1;
      if (d === 0) continue;
      if (pos === 0 && d === 1 && len > 1) out += "เอ็ด";
      else if (pos === 1 && d === 2) out += "ยี่สิบ";
      else if (pos === 1 && d === 1) out += "สิบ";
      else out += digits[d] + positions[pos];
    }
    return out;
  };

  const readInt = (intStr) => {
    if (!intStr || Number(intStr) === 0) return "";
    const groups = [];
    for (let i = intStr.length; i > 0; i -= 6) {
      groups.unshift(intStr.slice(Math.max(0, i - 6), i));
    }
    return groups
      .map((g, idx) => {
        const text = readUnderMillion(g);
        if (!text) return "";
        return text + "ล้าน".repeat(groups.length - idx - 1);
      })
      .join("");
  };

  const isNeg = num < 0;
  const [intPart, decPart] = Math.abs(num).toFixed(2).split(".");
  const bahtText = readInt(intPart);
  const satangText = readInt(decPart);

  let result = "";
  if (bahtText) result += `${bahtText}บาท`;
  result += satangText ? `${satangText}สตางค์` : "ถ้วน";
  return isNeg ? `ลบ${result}` : result;
}

const TAX_NO_WHT_NOTE =
  "ไม่หักภาษี ณ ที่จ่าย ผู้รับเงินมีหน้าที่ยื่นแบบแสดงรายการและชำระภาษีตามกฎหมายด้วยตนเอง";

// ===== ฟังก์ชันบันทึกกระเป๋าเงินระบบ (ใช้โครงสร้างเดียวกับ server.js) =====
async function recordSystemWalletTxLocal(client, opts) {
  const numAmount = Number(Number(opts.amount || 0).toFixed(2));
  if (numAmount <= 0) return null;

  const dupRes = await client.query(
    `SELECT sys_tx_id FROM sys_wallet_transactions WHERE tx_ref = $1 LIMIT 1`,
    [opts.txRef]
  );
  if (dupRes.rowCount > 0) return dupRes.rows[0];

  const wRes = await client.query(
    `SELECT * FROM sys_wallets WHERE wallet_code = $1 FOR UPDATE`,
    [opts.walletCode]
  );
  if (wRes.rowCount === 0) return null;

  const w = wRes.rows[0];
  const balBefore = Number(w.balance);
  const balAfter =
    opts.direction === "CREDIT"
      ? Number((balBefore + numAmount).toFixed(2))
      : Number((balBefore - numAmount).toFixed(2));

  if (opts.direction === "DEBIT" && balAfter < 0) {
    throw new Error(`ยอดเงินในกระเป๋าระบบ ${opts.walletCode} ไม่เพียงพอ (คงเหลือ ${balBefore})`);
  }

  await client.query(
    `UPDATE sys_wallets
     SET balance = $1,
         total_in = total_in + $2,
         total_out = total_out + $3,
         updated_at = NOW()
     WHERE sys_wallet_id = $4`,
    [
      balAfter,
      opts.direction === "CREDIT" ? numAmount : 0,
      opts.direction === "DEBIT" ? numAmount : 0,
      w.sys_wallet_id,
    ]
  );

  const txRes = await client.query(
    `INSERT INTO sys_wallet_transactions (
        sys_wallet_id, wallet_code, tx_ref, direction, category,
        amount, balance_before, balance_after,
        reference_type, reference_id, order_no,
        counterparty_account_id, counterparty_name,
        description, metadata, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     RETURNING *`,
    [
      w.sys_wallet_id,
      opts.walletCode,
      opts.txRef,
      opts.direction,
      opts.category,
      numAmount,
      balBefore,
      balAfter,
      opts.referenceType || "PAYOUT_BATCH",
      opts.referenceId ? String(opts.referenceId) : null,
      opts.orderNo || null,
      opts.counterpartyAccountId ? String(opts.counterpartyAccountId) : null,
      opts.counterpartyName || null,
      opts.description || "",
      JSON.stringify(opts.metadata || {}),
      opts.createdBy ? String(opts.createdBy) : "SYSTEM",
    ]
  );
  return txRes.rows[0];
}

// ===== ตรวจรหัส PIN Admin (ใช้ตาราง sys_approval_pins) =====
async function verifyAdminPayoutPin(client, adminAccountId, inputPin) {
  const cleanPin = String(inputPin || "").trim();
  if (!cleanPin) return false;

  const pinRes = await client.query(
    `SELECT pin_code
     FROM sys_approval_pins
     WHERE is_active = true
       AND (
         pin_purpose IN ('ADMIN_PAYOUT', 'SUPER_ADMIN', 'FINANCE_APPROVAL')
         OR ($1::text <> '' AND account_id::text = $1::text)
       )
     ORDER BY updated_at DESC
     LIMIT 5`,
    [String(adminAccountId || "")]
  );

  for (const row of pinRes.rows) {
    if (row.pin_code && row.pin_code !== "HASHED" && String(row.pin_code).trim() === cleanPin) {
      return true;
    }
  }
  return false;
}

// ===== ฟังก์ชันโอนเงินจริงตาม Batch + ออกใบสำคัญจ่าย (PV) บัญชีไทย =====
async function executePayoutBatch(pool, batchId, actorId = "SYSTEM_AUTO") {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const bRes = await client.query(
      `SELECT b.*, s.shop_name, s.address AS shop_address, s.phone AS shop_phone,
              s.vat_registered, s.tax_id, s.branch_name
       FROM daily_payout_batches b
       JOIN shops s ON s.shop_id = b.shop_id
       WHERE b.batch_id = $1
       FOR UPDATE OF b`,
      [batchId]
    );
    if (bRes.rowCount === 0) throw new Error("ไม่พบรอบการโอนเงินนี้");
    const batch = bRes.rows[0];

    if (batch.status === "PAID") {
      await client.query("COMMIT");
      return { already_paid: true, batch };
    }
    if (batch.status !== "APPROVED_SCHEDULED") {
      throw new Error(`สถานะรอบโอนไม่พร้อมจ่าย (${batch.status})`);
    }

    const netAmount = Number(batch.total_merchant_net || 0);
    const gpFee = Number(batch.total_gp_fee || 0);
    const sysFee = Number(batch.total_system_fee || 0);
    const totalRelease = Number((netAmount + gpFee + sysFee).toFixed(2));
    const ledgerRef = `SYS-PAYOUT-${batch.batch_no}`;

    // 1) ตัดเงินออกจากกองกลางพักเงิน (SYS_ESCROW_POOL)
    if (totalRelease > 0) {
      await recordSystemWalletTxLocal(client, {
        walletCode: "SYS_ESCROW_POOL",
        direction: "DEBIT",
        category: "ESCROW_RELEASE",
        amount: totalRelease,
        txRef: `${ledgerRef}-ESC-OUT`,
        referenceType: "PAYOUT_BATCH",
        referenceId: batch.batch_id,
        orderNo: batch.batch_no,
        counterpartyAccountId: batch.merchant_account_id,
        counterpartyName: batch.shop_name,
        description: `โอนปิดรอบยอดขายวันที่ ${formatThaiBuddhistDate(batch.sale_date_th)} ร้าน ${batch.shop_name}`,
        metadata: { batch_no: batch.batch_no, netAmount, gpFee, sysFee },
        createdBy: actorId,
      });
    }

    // 2) โอนค่า GP และค่าบริการระบบเข้ากระเป๋ารายได้ระบบ (หากมีรหัสกระเป๋าใน sys_wallets)
    if (gpFee > 0) {
      await recordSystemWalletTxLocal(client, {
        walletCode: "SYS_GP_REVENUE",
        direction: "CREDIT",
        category: "GP_FEE",
        amount: gpFee,
        txRef: `${ledgerRef}-GP-IN`,
        referenceType: "PAYOUT_BATCH",
        referenceId: batch.batch_id,
        orderNo: batch.batch_no,
        counterpartyName: batch.shop_name,
        description: `รายได้ GP รอบโอน ${batch.batch_no} ร้าน ${batch.shop_name}`,
        createdBy: actorId,
      });
    }
    if (sysFee > 0) {
      await recordSystemWalletTxLocal(client, {
        walletCode: "SYS_SYSTEM_FEE",
        direction: "CREDIT",
        category: "SYSTEM_FEE",
        amount: sysFee,
        txRef: `${ledgerRef}-SYSFEE-IN`,
        referenceType: "PAYOUT_BATCH",
        referenceId: batch.batch_id,
        orderNo: batch.batch_no,
        counterpartyName: batch.shop_name,
        description: `ค่าบริการระบบรอบโอน ${batch.batch_no} ร้าน ${batch.shop_name}`,
        createdBy: actorId,
      });
    }

    // 3) โอนยอดสุทธิเข้ากระเป๋า Banrao Wallet ของเจ้าของร้านค้า
    if (netAmount > 0) {
      const wRes = await client.query(
        `SELECT wallet_id, balance
         FROM wallets
         WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
         ORDER BY CASE WHEN owner_type IN ('PERSONAL', 'USER', 'CITIZEN') THEN 0 ELSE 1 END, created_at ASC
         LIMIT 1
         FOR UPDATE`,
        [batch.merchant_account_id]
      );
      if (wRes.rowCount === 0) {
        throw new Error(`ไม่พบกระเป๋า Banrao Wallet ของร้าน ${batch.shop_name}`);
      }
      const mw = wRes.rows[0];
      const balBefore = Number(mw.balance || 0);
      const balAfter = Number((balBefore + netAmount).toFixed(2));

      await client.query(
        `UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2`,
        [balAfter, mw.wallet_id]
      );

      await client.query(
        `INSERT INTO wallet_transactions (
            wallet_id, account_id, tx_ref, tx_type, direction,
            amount, balance_before, balance_after,
            reference_type, reference_id, counterparty_name,
            description, note, status, created_by
         ) VALUES (
            $1, $2, $3, 'SHOP_PAYOUT_SETTLEMENT', 'IN',
            $4, $5, $6,
            'PAYOUT_BATCH', $7, 'ระบบ Banrao (โอนยอดขาย)',
            $8, $9, 'COMPLETED', $10
         )`,
        [
          mw.wallet_id,
          String(batch.merchant_account_id),
          `PAYIN-${batch.batch_no}`,
          netAmount,
          balBefore,
          balAfter,
          String(batch.batch_id),
          `รับโอนยอดขายสุทธิ รอบ ${batch.batch_no} (${formatThaiBuddhistDate(batch.sale_date_th)})`,
          TAX_NO_WHT_NOTE,
          String(actorId),
        ]
      );
    }

    // 4) ออกใบสำคัญจ่าย (Payment Voucher - PV) มาตรฐานบัญชีไทยเก็บถาวร
    const saleYmd = new Date(batch.sale_date_th).toLocaleDateString("en-CA", {
      timeZone: "Asia/Bangkok",
    });
    const voucherNo = `PV-${getThaiDocDateCode(saleYmd)}-${String(batch.batch_id).padStart(4, "0")}`;
    const thaiText = numberToThaiBahtText(netAmount);

    const voucherSnapshot = {
      document_title_th: "ใบสำคัญจ่าย / หลักฐานการโอนเงินให้ผู้ประกอบการ",
      doc_no: voucherNo,
      batch_no: batch.batch_no,
      issue_date_th_label: formatThaiBuddhistDate(new Date()),
      sale_date_th_label: formatThaiBuddhistDate(batch.sale_date_th),
      payer: {
        name: "ระบบแพลตฟอร์มบ้านเรา (Banrao Platform)",
        method: "โอนเข้ากระเป๋าเงิน Banrao Wallet อัตโนมัติ",
        ledger_ref: ledgerRef,
      },
      payee: {
        shop_id: batch.shop_id,
        shop_name: batch.shop_name,
        branch_name: batch.branch_name || "สำนักงานใหญ่",
        tax_id: batch.tax_id || "-",
        address: batch.shop_address || "-",
        phone: batch.shop_phone || "-",
      },
      breakdown: {
        total_orders: batch.total_orders,
        gross_sales: Number(batch.total_gross_amount),
        affiliate_deducted: Number(batch.total_affiliate_fee),
        gp_base_amount: Number(batch.total_gp_base_amount),
        gp_fee: gpFee,
        system_fee: sysFee,
        wht_amount: 0,
        net_payout: netAmount,
        net_payout_thai_text: thaiText,
      },
      tax_disclaimer: TAX_NO_WHT_NOTE,
      approved_by_admin_id: batch.approved_by_admin_id || actorId,
      paid_by: actorId,
    };

    await client.query(
      `INSERT INTO thai_accounting_documents (
          doc_no, doc_type, issue_date_th, ref_batch_id, shop_id,
          issuer_account_id, recipient_account_id,
          subtotal_amount, affiliate_deducted, gp_base_amount, gp_and_system_fee,
          vat_amount, wht_amount, net_amount, net_amount_thai_text,
          tax_note, snapshot_json, approved_by_admin_id
       ) VALUES (
          $1, 'PAYOUT_VOUCHER', (NOW() AT TIME ZONE 'Asia/Bangkok')::date, $2, $3,
          $4, $5,
          $6, $7, $8, $9,
          0, 0, $10, $11,
          $12, $13::jsonb, $14
       )
       ON CONFLICT (doc_no) DO NOTHING`,
      [
        voucherNo,
        batch.batch_id,
        batch.shop_id,
        String(actorId),
        String(batch.merchant_account_id),
        Number(batch.total_gross_amount),
        Number(batch.total_affiliate_fee),
        Number(batch.total_gp_base_amount),
        Number((gpFee + sysFee).toFixed(2)),
        netAmount,
        thaiText,
        TAX_NO_WHT_NOTE,
        JSON.stringify(voucherSnapshot),
        batch.approved_by_admin_id || String(actorId),
      ]
    );

    // 5) อัปเดตสถานะรอบโอนเป็น PAID
    const updBatch = await client.query(
      `UPDATE daily_payout_batches
       SET status = 'PAID',
           paid_at = NOW(),
           voucher_no = $1,
           ledger_ref = $2,
           updated_at = NOW()
       WHERE batch_id = $3
       RETURNING *`,
      [voucherNo, ledgerRef, batch.batch_id]
    );

    await client.query("COMMIT");
    return { already_paid: false, batch: updBatch.rows[0], voucher_no: voucherNo };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
router.get("/admin/settlement/settings", async (req, res) => {
  try {
    const pool = getPool(req);
    const { rows } = await pool.query(
      `SELECT * FROM system_settlement_settings WHERE setting_key = 'GLOBAL_SHOP_SETTLEMENT' LIMIT 1`
    );
    res.json({
      success: true,
      settings: rows[0] || {
        setting_key: "GLOBAL_SHOP_SETTLEMENT",
        merchant_delay_days: 1,
        affiliate_delay_days: 3,
        settlement_cutoff_mode: "NEXT_DAY",
        auto_payout_enabled: false,
        village_gp_share_percent: 20,
        shop_referrer_gp_percent: 10,
        village_referrer_gp_percent: 5,
        shop_open_referrer_percent: 10,
        package_village_share_percent: 15,
        package_referrer_percent: 10,
      },
    });
  } catch (err) {
    console.error("GET /admin/settlement/settings error:", err);
    res.status(500).json({ success: false, message: "โหลดตั้งค่ารอบโอนไม่สำเร็จ" });
  }
});

router.put("/admin/settlement/settings", async (req, res) => {
  try {
    const pool = getPool(req);
    const {
      merchant_delay_days = 1,
      affiliate_delay_days = 3,
      settlement_cutoff_mode = "NEXT_DAY",
      auto_payout_enabled = false,
      village_gp_share_percent = 20,
      shop_referrer_gp_percent = 10,
      village_referrer_gp_percent = 5,
      shop_open_referrer_percent = 10,
      package_village_share_percent = 15,
      package_referrer_percent = 10,
      updated_by = "ADMIN",
    } = req.body;

    const clampPct = (v) => Math.min(100, Math.max(0, Number(v) || 0));

    const { rows } = await pool.query(
      `INSERT INTO system_settlement_settings (
          setting_key, merchant_delay_days, affiliate_delay_days,
          settlement_cutoff_mode, auto_payout_enabled,
          village_gp_share_percent, shop_referrer_gp_percent, village_referrer_gp_percent,
          shop_open_referrer_percent, package_village_share_percent, package_referrer_percent,
          updated_by, updated_at
       ) VALUES ('GLOBAL_SHOP_SETTLEMENT', $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, NOW())
       ON CONFLICT (setting_key)
       DO UPDATE SET
          merchant_delay_days = EXCLUDED.merchant_delay_days,
          affiliate_delay_days = EXCLUDED.affiliate_delay_days,
          settlement_cutoff_mode = EXCLUDED.settlement_cutoff_mode,
          auto_payout_enabled = EXCLUDED.auto_payout_enabled,
          village_gp_share_percent = EXCLUDED.village_gp_share_percent,
          shop_referrer_gp_percent = EXCLUDED.shop_referrer_gp_percent,
          village_referrer_gp_percent = EXCLUDED.village_referrer_gp_percent,
          shop_open_referrer_percent = EXCLUDED.shop_open_referrer_percent,
          package_village_share_percent = EXCLUDED.package_village_share_percent,
          package_referrer_percent = EXCLUDED.package_referrer_percent,
          updated_by = EXCLUDED.updated_by,
          updated_at = NOW()
       RETURNING *`,
      [
        Math.max(0, parseInt(merchant_delay_days, 10) || 0),
        Math.max(0, parseInt(affiliate_delay_days, 10) || 0),
        settlement_cutoff_mode,
        Boolean(auto_payout_enabled),
        clampPct(village_gp_share_percent),
        clampPct(shop_referrer_gp_percent),
        clampPct(village_referrer_gp_percent),
        clampPct(shop_open_referrer_percent),
        clampPct(package_village_share_percent),
        clampPct(package_referrer_percent),
        String(updated_by),
      ]
    );
    res.json({ success: true, settings: rows[0] });
  } catch (err) {
    console.error("PUT /admin/settlement/settings error:", err);
    res.status(500).json({ success: false, message: "บันทึกตั้งค่ารอบโอนไม่สำเร็จ" });
  }
});

// ============================================================================
// 2. แยกรายชื่อร้านค้ารายวัน (ยอดขาย / ลบค่าการตลาด / ฐาน GP / หัก GP+ระบบ / ยอดโอนสุทธิ)
// ============================================================================
router.get("/admin/settlement/daily-shops", async (req, res) => {
  try {
    const pool = getPool(req);
    const dateStr = req.query.date || getThaiTodayYMD();

    const { rows } = await pool.query(
      `SELECT
          s.shop_id,
          s.shop_name,
          s.owner_account_id AS merchant_account_id,
          s.phone AS shop_phone,
          s.address AS shop_address,
          s.vat_registered,
          s.tax_id,
          s.branch_name,
          COUNT(o.order_id)::int AS total_orders,
          COUNT(o.order_id) FILTER (WHERE o.status = 'COMPLETED')::int AS completed_orders,
          COALESCE(SUM(o.subtotal_amount), 0)::numeric(14,2) AS gross_sales,
          COALESCE(SUM(o.affiliate_fee_amount), 0)::numeric(14,2) AS affiliate_fee_total,
          COALESCE(
            SUM(CASE WHEN o.gp_base_amount > 0 THEN o.gp_base_amount ELSE GREATEST(0, o.subtotal_amount - COALESCE(o.affiliate_fee_amount, 0)) END),
            0
          )::numeric(14,2) AS gp_base_total,
          COALESCE(SUM(o.gp_amount), 0)::numeric(14,2) AS gp_fee_total,
          COALESCE(SUM(o.system_fee_amount), 0)::numeric(14,2) AS system_fee_total,
          COALESCE(SUM(o.merchant_net_amount), 0)::numeric(14,2) AS merchant_net_total,
          (
            SELECT json_build_object(
              'batch_id', b.batch_id,
              'batch_no', b.batch_no,
              'status', b.status,
              'transfer_mode', b.transfer_mode,
              'scheduled_payout_at', b.scheduled_payout_at,
              'paid_at', b.paid_at,
              'voucher_no', b.voucher_no,
              'approved_by_admin_id', b.approved_by_admin_id
            )
            FROM daily_payout_batches b
            WHERE b.shop_id = s.shop_id AND b.sale_date_th = $1::date
            ORDER BY b.batch_id DESC
            LIMIT 1
          ) AS payout_batch
       FROM shop_orders o
       JOIN shops s ON s.shop_id = o.shop_id
       WHERE (o.created_at AT TIME ZONE 'Asia/Bangkok')::date = $1::date
         AND o.status NOT IN ('CANCELLED', 'REJECTED')
       GROUP BY s.shop_id, s.shop_name, s.owner_account_id, s.phone, s.address, s.vat_registered, s.tax_id, s.branch_name
       ORDER BY merchant_net_total DESC, s.shop_name ASC`,
      [dateStr]
    );

    const grandTotal = rows.reduce(
      (acc, r) => ({
        shops_count: acc.shops_count + 1,
        total_orders: acc.total_orders + Number(r.total_orders || 0),
        gross_sales: Number((acc.gross_sales + Number(r.gross_sales || 0)).toFixed(2)),
        affiliate_fee_total: Number((acc.affiliate_fee_total + Number(r.affiliate_fee_total || 0)).toFixed(2)),
        gp_base_total: Number((acc.gp_base_total + Number(r.gp_base_total || 0)).toFixed(2)),
        gp_fee_total: Number((acc.gp_fee_total + Number(r.gp_fee_total || 0)).toFixed(2)),
        system_fee_total: Number((acc.system_fee_total + Number(r.system_fee_total || 0)).toFixed(2)),
        wht_total: 0,
        merchant_net_total: Number((acc.merchant_net_total + Number(r.merchant_net_total || 0)).toFixed(2)),
      }),
      {
        shops_count: 0,
        total_orders: 0,
        gross_sales: 0,
        affiliate_fee_total: 0,
        gp_base_total: 0,
        gp_fee_total: 0,
        system_fee_total: 0,
        wht_total: 0,
        merchant_net_total: 0,
      }
    );

    res.json({
      success: true,
      date: dateStr,
      date_th_label: formatThaiBuddhistDate(`${dateStr}T12:00:00+07:00`),
      tax_disclaimer: TAX_NO_WHT_NOTE,
      grand_total: grandTotal,
      shops: rows,
    });
  } catch (err) {
    console.error("GET /admin/settlement/daily-shops error:", err);
    res.status(500).json({ success: false, message: "โหลดสรุปรายวันแยกร้านไม่สำเร็จ" });
  }
});

// ============================================================================
// 3. Admin ยืนยัน PIN + ตั้งเวลาโอนล่วงหน้า (หรือโอนทันทีเมื่อถึงเวลา)
// ============================================================================
router.post("/admin/settlement/approve-schedule", async (req, res) => {
  const {
    sale_date_th,
    shop_id,
    admin_account_id,
    admin_pin,
    scheduled_payout_at,
    transfer_mode = "ADMIN_PIN_SCHEDULED",
    execute_immediately = false,
  } = req.body;

  if (!sale_date_th || !shop_id || !admin_pin) {
    return res.status(400).json({ success: false, message: "กรุณาระบุวันที่ ร้านค้า และรหัส PIN Admin" });
  }

  const pool = getPool(req);
  const client = await pool.connect();
  try {
    const isPinValid = await verifyAdminPayoutPin(client, admin_account_id, admin_pin);
    if (!isPinValid) {
      return res.status(403).json({ success: false, message: "รหัส PIN Admin ไม่ถูกต้อง หรือไม่มีสิทธิ์อนุมัติโอนเงิน" });
    }

    // ดึงยอดสรุปรายวันของร้านนี้
    const sumRes = await client.query(
      `SELECT
          s.shop_id,
          s.owner_account_id AS merchant_account_id,
          COUNT(o.order_id)::int AS total_orders,
          COALESCE(SUM(o.subtotal_amount), 0)::numeric(14,2) AS gross_sales,
          COALESCE(SUM(o.affiliate_fee_amount), 0)::numeric(14,2) AS affiliate_fee_total,
          COALESCE(SUM(CASE WHEN o.gp_base_amount > 0 THEN o.gp_base_amount ELSE GREATEST(0, o.subtotal_amount - COALESCE(o.affiliate_fee_amount, 0)) END), 0)::numeric(14,2) AS gp_base_total,
          COALESCE(SUM(o.gp_amount), 0)::numeric(14,2) AS gp_fee_total,
          COALESCE(SUM(o.system_fee_amount), 0)::numeric(14,2) AS system_fee_total,
          COALESCE(SUM(o.merchant_net_amount), 0)::numeric(14,2) AS merchant_net_total
       FROM shop_orders o
       JOIN shops s ON s.shop_id = o.shop_id
       WHERE o.shop_id = $1
         AND (o.created_at AT TIME ZONE 'Asia/Bangkok')::date = $2::date
         AND o.status NOT IN ('CANCELLED', 'REJECTED')
       GROUP BY s.shop_id, s.owner_account_id`,
      [shop_id, sale_date_th]
    );

    if (sumRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบยอดขายของร้านนี้ในวันที่เลือก" });
    }
    const row = sumRes.rows[0];

    // เช็กว่ามี Batch ของวันและร้านนี้อยู่แล้วหรือไม่
    const existRes = await client.query(
      `SELECT * FROM daily_payout_batches WHERE shop_id = $1 AND sale_date_th = $2::date LIMIT 1`,
      [shop_id, sale_date_th]
    );
    if (existRes.rowCount > 0 && existRes.rows[0].status === "PAID") {
      return res.status(400).json({ success: false, message: "รอบยอดขายนี้ถูกโอนเงินเรียบร้อยแล้ว" });
    }

    const scheduleIso = execute_immediately
      ? new Date().toISOString()
      : scheduled_payout_at || new Date().toISOString();

    let batch;
    if (existRes.rowCount > 0) {
      const upd = await client.query(
        `UPDATE daily_payout_batches
         SET total_orders = $1, total_gross_amount = $2, total_affiliate_fee = $3,
             total_gp_base_amount = $4, total_gp_fee = $5, total_system_fee = $6,
             total_merchant_net = $7, transfer_mode = $8, scheduled_payout_at = $9::timestamptz,
             status = 'APPROVED_SCHEDULED', approved_by_admin_id = $10, approved_at = NOW(), updated_at = NOW()
         WHERE batch_id = $11
         RETURNING *`,
        [
          row.total_orders, row.gross_sales, row.affiliate_fee_total,
          row.gp_base_total, row.gp_fee_total, row.system_fee_total,
          row.merchant_net_total, transfer_mode, scheduleIso,
          String(admin_account_id || "ADMIN"), existRes.rows[0].batch_id,
        ]
      );
      batch = upd.rows[0];
    } else {
      const batchNo = `PAY-${getThaiDocDateCode(sale_date_th)}-${Math.floor(1000 + Math.random() * 9000)}`;
      const ins = await client.query(
        `INSERT INTO daily_payout_batches (
            batch_no, sale_date_th, shop_id, merchant_account_id,
            total_orders, total_gross_amount, total_affiliate_fee,
            total_gp_base_amount, total_gp_fee, total_system_fee,
            total_wht_amount, total_merchant_net,
            transfer_mode, scheduled_payout_at, status,
            approved_by_admin_id, approved_at
         ) VALUES (
            $1, $2::date, $3, $4,
            $5, $6, $7,
            $8, $9, $10,
            0, $11,
            $12, $13::timestamptz, 'APPROVED_SCHEDULED',
            $14, NOW()
         ) RETURNING *`,
        [
          batchNo, sale_date_th, row.shop_id, row.merchant_account_id,
          row.total_orders, row.gross_sales, row.affiliate_fee_total,
          row.gp_base_total, row.gp_fee_total, row.system_fee_total,
          row.merchant_net_total, transfer_mode, scheduleIso,
          String(admin_account_id || "ADMIN"),
        ]
      );
      batch = ins.rows[0];
    }

    client.release();

    // ถ้าเลือกโอนทันที หรือเวลาที่ตั้งไว้ถึงแล้ว ให้โอนทันทีเลย
    if (execute_immediately || new Date(scheduleIso) <= new Date()) {
      const execResult = await executePayoutBatch(pool, batch.batch_id, String(admin_account_id || "ADMIN"));
      return res.json({
        success: true,
        message: "อนุมัติและโอนเงินให้ร้านค้าเรียบร้อยแล้ว",
        batch: execResult.batch,
        voucher_no: execResult.voucher_no,
      });
    }

    return res.json({
      success: true,
      message: "อนุมัติและตั้งเวลาโอนอัตโนมัติเรียบร้อยแล้ว",
      batch,
    });
  } catch (err) {
    try { client.release(); } catch {}
    console.error("POST /admin/settlement/approve-schedule error:", err);
    res.status(500).json({ success: false, message: err.message || "อนุมัติตั้งเวลาโอนไม่สำเร็จ" });
  }
});

// ============================================================================
// 4. ออกบิลขายเต็มรูปแบบฝั่งผู้ขาย (เก็บ Snapshot ถาวรเพื่อปริ้นย้อนหลังได้)
// ============================================================================
router.get("/merchant/shops/:shop_id/orders/:order_id/receipt", async (req, res) => {
  try {
    const pool = getPool(req);
    const { shop_id, order_id } = req.params;

    const existing = await pool.query(
      `SELECT * FROM thai_accounting_documents
       WHERE ref_order_id = $1 AND shop_id = $2 AND doc_type IN ('SALES_RECEIPT', 'TAX_INVOICE')
       ORDER BY doc_id DESC LIMIT 1`,
      [String(order_id), shop_id]
    );
    if (existing.rowCount > 0) {
      return res.json({ success: true, document: existing.rows[0] });
    }

    const ordRes = await pool.query(
      `SELECT o.*, s.shop_name, s.address AS shop_address, s.phone AS shop_phone,
              s.vat_registered, s.tax_id, s.branch_name, s.owner_account_id
       FROM shop_orders o
       JOIN shops s ON s.shop_id = o.shop_id
       WHERE o.order_id = $1 AND o.shop_id = $2 LIMIT 1`,
      [order_id, shop_id]
    );
    if (ordRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบคำสั่งซื้อของร้านนี้" });
    }
    const order = ordRes.rows[0];

    const itemsRes = await pool.query(
      `SELECT item_id, item_name, unit_price, quantity, total_price
       FROM shop_order_items WHERE order_id = $1 ORDER BY created_at ASC`,
      [order_id]
    );

    const isVat = Boolean(order.vat_registered && order.tax_id);
    const docType = isVat ? "TAX_INVOICE" : "SALES_RECEIPT";
    const prefix = isVat ? "INV" : "REC";
    const issueYmd = new Date(order.created_at).toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
    const docNo = `${prefix}-${getThaiDocDateCode(issueYmd)}-${String(order.order_no || "").slice(-4)}`;

    const totalAmount = Number(order.total_amount || 0);
    const vatAmount = isVat ? Number(((totalAmount * 7) / 107).toFixed(2)) : 0;
    const beforeVat = Number((totalAmount - vatAmount).toFixed(2));
    const thaiText = numberToThaiBahtText(totalAmount);

    const snapshot = {
      document_title_th: isVat ? "ใบกำกับภาษี / ใบเสร็จรับเงิน" : "ใบเสร็จรับเงิน / บิลเงินสด",
      doc_no: docNo,
      issue_date_th_label: formatThaiBuddhistDate(order.created_at),
      order_no: order.order_no,
      queue_number: order.queue_number,
      seller: {
        shop_id: order.shop_id,
        shop_name: order.shop_name,
        branch_name: order.branch_name || "สำนักงานใหญ่",
        tax_id: order.tax_id || "-",
        vat_registered: isVat,
        address: order.shop_address || "-",
        phone: order.shop_phone || "-",
      },
      buyer: {
        name: order.buyer_name || "ลูกค้าทั่วไป",
        phone: order.buyer_phone || "-",
        address: order.delivery_address || "-",
        fulfillment_type: order.fulfillment_type,
      },
      items: itemsRes.rows,
      totals: {
        subtotal_amount: Number(order.subtotal_amount || 0),
        delivery_fee: Number(order.delivery_fee || 0),
        before_vat_amount: beforeVat,
        vat_rate: isVat ? 7 : 0,
        vat_amount: vatAmount,
        grand_total: totalAmount,
        grand_total_thai_text: thaiText,
      },
      payment_method: "Banrao Wallet (ระบบพักเงินกลาง Escrow)",
      wallet_tx_ref: order.wallet_tx_ref,
    };

    const ins = await pool.query(
      `INSERT INTO thai_accounting_documents (
          doc_no, doc_type, issue_date_th, ref_order_id, shop_id,
          issuer_account_id, recipient_account_id,
          subtotal_amount, affiliate_deducted, gp_base_amount, gp_and_system_fee,
          vat_amount, wht_amount, net_amount, net_amount_thai_text,
          tax_note, snapshot_json
       ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,0,$13,$14,$15,$16::jsonb)
       ON CONFLICT (doc_no) DO UPDATE SET doc_no = EXCLUDED.doc_no
       RETURNING *`,
      [
        docNo, docType, issueYmd, String(order.order_id), order.shop_id,
        String(order.owner_account_id), String(order.buyer_account_id),
        Number(order.subtotal_amount || 0), Number(order.affiliate_fee_amount || 0),
        Number(order.gp_base_amount || order.subtotal_amount || 0),
        Number((Number(order.gp_amount || 0) + Number(order.system_fee_amount || 0)).toFixed(2)),
        vatAmount, totalAmount, thaiText,
        isVat ? "ราคารวมภาษีมูลค่าเพิ่ม 7% แล้ว" : "ร้านค้าไม่ได้จดทะเบียนภาษีมูลค่าเพิ่ม",
        JSON.stringify(snapshot),
      ]
    );

    res.json({ success: true, document: ins.rows[0] });
  } catch (err) {
    console.error("GET merchant receipt error:", err);
    res.status(500).json({ success: false, message: "ออกบิลขายไม่สำเร็จ" });
  }
});

// ============================================================================
// 5. ดูเอกสารบัญชีไทยย้อนหลังด้วยเลขที่เอกสาร (PV / INV / REC)
// ============================================================================
router.get("/accounting/documents/:doc_no", async (req, res) => {
  try {
    const pool = getPool(req);
    const { rows } = await pool.query(
      `SELECT * FROM thai_accounting_documents WHERE doc_no = $1 LIMIT 1`,
      [req.params.doc_no]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบเอกสารบัญชีเลขที่นี้" });
    }
    res.json({ success: true, document: rows[0] });
  } catch (err) {
    console.error("GET /accounting/documents/:doc_no error:", err);
    res.status(500).json({ success: false, message: "โหลดเอกสารบัญชีไม่สำเร็จ" });
  }
});

// ============================================================================
// 6. Auto-Payout Scheduler (ตรวจทุก 60 วินาที เมื่อถึงเวลาที่ Admin ตั้งไว้ จะโอนอัตโนมัติ)
// ============================================================================
let schedulerStarted = false;
function startSettlementScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  setInterval(async () => {
    try {
      const pool = getPool(null);
      const dueRes = await pool.query(
        `SELECT batch_id FROM daily_payout_batches
         WHERE status = 'APPROVED_SCHEDULED' AND scheduled_payout_at <= NOW()
         ORDER BY scheduled_payout_at ASC
         LIMIT 10`
      );
      for (const row of dueRes.rows) {
        try {
          await executePayoutBatch(pool, row.batch_id, "SYSTEM_AUTO_SCHEDULER");
          console.log(`[SETTLEMENT] Auto-paid batch_id=${row.batch_id}`);
        } catch (err) {
          console.error(`[SETTLEMENT] Failed batch_id=${row.batch_id}:`, err.message);
        }
      }
    } catch (err) {
      // ป้องกัน crash กรณี DB ยังไม่พร้อม
    }
  }, 60 * 1000);
}
startSettlementScheduler();

module.exports = router;