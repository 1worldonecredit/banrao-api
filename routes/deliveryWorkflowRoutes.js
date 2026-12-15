const express = require("express");
const router = express.Router();

function getPool(req) {
  return req.pgPool || req.app?.locals?.pgPool || req.app?.get?.("pgPool");
}

function calcDistanceMeters(lat1, lng1, lat2, lng2) {
  if (!lat1 || !lng1 || !lat2 || !lng2) return 0;
  const R = 6371000;
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ฟังก์ชันกลางสำหรับปิดงาน: โอนเงินคนขับทันที + ตั้งรอบจ่ายเงินร้านค้าตามกฎหลังบ้าน + บันทึกพฤติกรรม
async function finalizeJobAndPayout(client, { jobId, confirmType, rating = null, reviewNote = null }) {
  const jRes = await client.query(
    `SELECT * FROM shipper_job_board WHERE job_id::text = $1::text FOR UPDATE`,
    [String(jobId)]
  );
  if (jRes.rowCount === 0) throw new Error("ไม่พบข้อมูลงานจัดส่ง");
  const job = jRes.rows[0];
  if (job.status === "COMPLETED") return job;

  const ordRes = await client.query(
    `SELECT o.*, s.owner_account_id, s.shop_name
     FROM shop_orders o
     JOIN shops s ON o.shop_id = s.shop_id
     WHERE o.order_id::text = $1::text FOR UPDATE`,
    [String(job.ref_order_id)]
  );
  const order = ordRes.rows[0];

  // 1) โอนเงินค่าส่ง + คืนเงินประกันสินค้าเข้า Banrao Wallet ของคนขับทันที
  const collateral = job.collateral_status === "LOCKED" ? Number(job.item_collateral_amount || 0) : 0;
  const earning = Number(job.shipper_net_earning || 0);
  const totalRiderCredit = Number((collateral + earning).toFixed(2));

  if (totalRiderCredit > 0 && job.assigned_account_id) {
    const wRes = await client.query(
      `SELECT wallet_id, balance, COALESCE(locked_balance, 0) AS locked_balance
       FROM wallets
       WHERE account_id::text = $1::text AND (status IS NULL OR status = 'ACTIVE')
       ORDER BY CASE WHEN owner_type IN ('PERSONAL','USER','CITIZEN') THEN 0 ELSE 1 END, created_at ASC
       LIMIT 1 FOR UPDATE`,
      [String(job.assigned_account_id)]
    );
    if (wRes.rowCount > 0) {
      const w = wRes.rows[0];
      const balBefore = Number(w.balance || 0);
      const balAfter = Number((balBefore + totalRiderCredit).toFixed(2));
      const newLocked = Math.max(0, Number((Number(w.locked_balance || 0) - collateral).toFixed(2)));
      const txRef = `JOB-PAID-${job.job_no}`;

      await client.query(
        `UPDATE wallets SET balance = $1, locked_balance = $2, updated_at = NOW() WHERE wallet_id::text = $3::text`,
        [balAfter, newLocked, String(w.wallet_id)]
      );
      await client.query(
        `INSERT INTO wallet_transactions (
            wallet_id, account_id, tx_ref, tx_type, direction,
            amount, balance_before, balance_after,
            reference_type, reference_id, counterparty_name, description, status, created_by
         ) VALUES ($1,$2,$3,'SHIPPER_INSTANT_PAYOUT','IN',$4,$5,$6,'SHIPPER_JOB',$7,'ระบบบ้านเรา Shipper',$8,'COMPLETED',$2)`,
        [
          String(w.wallet_id),
          String(job.assigned_account_id),
          txRef,
          totalRiderCredit,
          balBefore,
          balAfter,
          String(job.job_id),
          `รับเงินค่าส่ง ฿${earning} + คืนเงินประกัน ฿${collateral} งาน #${job.job_no}`,
        ]
      );
    }
  }

  // 2) ตั้งรายการจ่ายเงินค่าสินค้าให้ร้านค้าตามกฎหลังบ้าน (0 วัน = จ่ายเลย / 1-N วัน = โอนอัตโนมัติ)
  if (order) {
    const feeRes = await client.query(`SELECT * FROM sys_shop_fee_settings ORDER BY setting_id ASC LIMIT 1`);
    const feeCfg = feeRes.rows[0] || {};
    const delayDays = Math.max(0, Number(feeCfg.merchant_payout_delay_days || 0));
    const payoutHour = Math.min(23, Math.max(0, Number(feeCfg.merchant_payout_hour ?? 10)));

    const merchantNet = Number(order.merchant_net_amount || 0);
    await client.query(
      `INSERT INTO merchant_settlement_queue (
          order_id, shop_id, merchant_account_id,
          gross_amount, gp_amount, system_fee_amount, affiliate_fee_amount,
          net_payout_amount, payout_delay_days, scheduled_release_at, status
       ) VALUES (
          $1::uuid, $2::uuid, $3::uuid,
          $4, $5, $6, $7,
          $8, $9,
          CASE WHEN $9 = 0 THEN NOW()
               ELSE (DATE_TRUNC('day', NOW() + ($9 || ' days')::interval) + ($10 || ' hours')::interval)
          END,
          'PENDING_RELEASE'
       ) ON CONFLICT (order_id) DO NOTHING`,
      [
        String(order.order_id),
        String(order.shop_id),
        String(order.owner_account_id),
        Number(order.subtotal_amount || 0),
        Number(order.gp_amount || 0),
        Number(order.system_fee_amount || 0),
        Number(order.affiliate_fee_amount || 0),
        merchantNet,
        delayDays,
        String(payoutHour),
      ]
    );

    // ปลดล็อกเงินพักฝั่งผู้ซื้อ
    await client.query(
      `UPDATE wallets
       SET locked_balance = GREATEST(0, COALESCE(locked_balance, 0) - $1), updated_at = NOW()
       WHERE account_id::text = $2::text`,
      [Number(order.total_amount || 0), String(order.buyer_account_id)]
    );

    await client.query(
      `UPDATE shop_orders
       SET status = 'COMPLETED', escrow_status = 'RELEASED', updated_at = NOW()
       WHERE order_id::text = $1::text`,
      [String(order.order_id)]
    );

    // 3) บันทึกสถิติพฤติกรรมลูกค้า
    const isLeaveAtDrop = job.buyer_delivery_mode === "LEAVE_AT_DROP" ? 1 : 0;
    const isAutoAccept = confirmType === "AUTO_TIMEOUT_5M" ? 1 : 0;
    await client.query(
      `INSERT INTO delivery_behavior_metrics (
          account_id, buyer_total_orders, buyer_leave_at_drop_count, buyer_auto_accept_count, updated_at
       ) VALUES ($1::uuid, 1, $2, $3, NOW())
       ON CONFLICT (account_id) DO UPDATE SET
          buyer_total_orders = delivery_behavior_metrics.buyer_total_orders + 1,
          buyer_leave_at_drop_count = delivery_behavior_metrics.buyer_leave_at_drop_count + $2,
          buyer_auto_accept_count = delivery_behavior_metrics.buyer_auto_accept_count + $3,
          updated_at = NOW()`,
      [String(order.buyer_account_id), isLeaveAtDrop, isAutoAccept]
    );
  }

  // 4) บันทึกสถิติความตรงเวลาและคะแนนดาวของคนขับ
  const diffMin = Number(job.delivery_time_diff_minutes || 0);
  const isOnTime = diffMin >= 0 ? 1 : 0;
  const isLate = diffMin < 0 ? 1 : 0;
  const validRating = rating && Number(rating) >= 1 && Number(rating) <= 5 ? Number(rating) : 5;

  if (job.assigned_account_id) {
    await client.query(
      `INSERT INTO delivery_behavior_metrics (
          account_id, shipper_total_deliveries, shipper_on_time_count, shipper_late_count,
          shipper_rating_sum, shipper_rating_count, updated_at
       ) VALUES ($1::uuid, 1, $2, $3, $4, 1, NOW())
       ON CONFLICT (account_id) DO UPDATE SET
          shipper_total_deliveries = delivery_behavior_metrics.shipper_total_deliveries + 1,
          shipper_on_time_count = delivery_behavior_metrics.shipper_on_time_count + $2,
          shipper_late_count = delivery_behavior_metrics.shipper_late_count + $3,
          shipper_rating_sum = delivery_behavior_metrics.shipper_rating_sum + $4,
          shipper_rating_count = delivery_behavior_metrics.shipper_rating_count + 1,
          updated_at = NOW()`,
      [String(job.assigned_account_id), isOnTime, isLate, validRating]
    );
  }

  const upd = await client.query(
    `UPDATE shipper_job_board
     SET status = 'COMPLETED',
         collateral_status = 'RELEASED',
         buyer_confirmed_at = NOW(),
         buyer_confirm_type = $2,
         buyer_rating = $3,
         buyer_review_note = $4,
         completed_at = NOW(),
         updated_at = NOW()
     WHERE job_id::text = $1::text
     RETURNING *`,
    [String(job.job_id), confirmType, validRating, reviewNote || null]
  );

  await client.query(
    `UPDATE shipper_profiles SET completed_jobs_count = COALESCE(completed_jobs_count, 0) + 1, updated_at = NOW()
     WHERE shipper_id::text = $1::text`,
    [String(job.assigned_shipper_id)]
  );

  return upd.rows[0];
}

// 1. ไรเดอร์กด "ถึงร้านแล้ว" -> เปิด QR Code ให้ร้านสแกน
router.post("/delivery/shipper/arrived-shop", async (req, res) => {
  const { job_id, account_id } = req.body || {};
  const pool = getPool(req);
  try {
    const upd = await pool.query(
      `UPDATE shipper_job_board
       SET arrived_shop_at = COALESCE(arrived_shop_at, NOW()),
           updated_at = NOW()
       WHERE job_id::text = $1::text AND assigned_account_id::text = $2::text
       RETURNING *`,
      [String(job_id), String(account_id)]
    );
    if (upd.rowCount === 0) return res.status(404).json({ success: false, message: "ไม่พบงานของคุณ" });
    const job = upd.rows[0];
    const qrPayload = JSON.stringify({
      type: "BANRAO_PICKUP_QR",
      job_id: job.job_id,
      job_no: job.job_no,
      verify_code: job.pickup_verify_code,
      shipper_account_id: job.assigned_account_id,
    });
    res.json({ success: true, job, qr_payload: qrPayload, verify_code: job.pickup_verify_code });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 2. ร้านค้าสแกน QR ของไรเดอร์ -> ดึงข้อมูล Order + รูปหน้าคนขับ + รายการสินค้าให้ร้านติ๊ก Checkbox
router.post("/delivery/merchant/scan", async (req, res) => {
  const { qr_data, verify_code, shop_id } = req.body || {};
  const pool = getPool(req);
  try {
    let parsedJobId = null;
    let parsedCode = verify_code || null;

    if (qr_data) {
      try {
        const obj = typeof qr_data === "string" ? JSON.parse(qr_data) : qr_data;
        parsedJobId = obj.job_id || null;
        parsedCode = obj.verify_code || parsedCode;
      } catch {
        parsedCode = String(qr_data).trim();
      }
    }

    const jRes = await pool.query(
      `SELECT j.*,
              sp.full_name AS shipper_name,
              sp.phone AS shipper_phone,
              COALESCE(to_jsonb(sp)->>'license_plate', to_jsonb(sp)->>'vehicle_plate') AS vehicle_plate,
              COALESCE(to_jsonb(sp)->>'license_plate', to_jsonb(sp)->>'vehicle_plate') AS license_plate,
              to_jsonb(sp)->>'vehicle_type' AS vehicle_type,
              COALESCE(
                NULLIF(to_jsonb(sp)->>'avatar_url', ''),
                NULLIF(to_jsonb(sp)->>'face_photo_url', ''),
                NULLIF(to_jsonb(sp)->>'selfie_url', ''),
                NULLIF(to_jsonb(sp)->>'profile_photo_url', ''),
                NULLIF(to_jsonb(up)->>'profile_image', ''),
                NULLIF(to_jsonb(up)->>'avatar_url', ''),
                ''
              ) AS driver_face_photo,
              m.shipper_total_deliveries,
              m.shipper_on_time_count,
              m.shipper_late_count,
              m.shipper_rating_sum,
              m.shipper_rating_count
       FROM shipper_job_board j
       LEFT JOIN shipper_profiles sp ON j.assigned_shipper_id = sp.shipper_id
       LEFT JOIN user_accounts ua ON j.assigned_account_id = ua.account_id
       LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
       LEFT JOIN delivery_behavior_metrics m ON j.assigned_account_id = m.account_id
       WHERE ($1::text IS NOT NULL AND j.job_id::text = $1::text)
          OR ($2::text IS NOT NULL AND j.pickup_verify_code = $2::text)
       LIMIT 1`,
      [parsedJobId ? String(parsedJobId) : null, parsedCode ? String(parsedCode) : null]
    );

    if (jRes.rowCount === 0) throw new Error("ไม่พบข้อมูลไรเดอร์จาก QR Code นี้");
    const job = jRes.rows[0];

    const ordRes = await pool.query(
      `SELECT o.*,
              bm.buyer_total_orders,
              bm.buyer_leave_at_drop_count,
              bm.buyer_auto_accept_count,
              bm.buyer_late_reject_count
       FROM shop_orders o
       LEFT JOIN delivery_behavior_metrics bm ON o.buyer_account_id = bm.account_id
       WHERE o.order_id::text = $1::text
       LIMIT 1`,
      [String(job.ref_order_id)]
    );
    if (ordRes.rowCount === 0) throw new Error("ไม่พบคำสั่งซื้อที่เชื่อมกับงานนี้");
    const order = ordRes.rows[0];

    if (shop_id && String(order.shop_id) !== String(shop_id)) {
      throw new Error("QR Code นี้เป็นของออเดอร์ร้านอื่น กรุณาตรวจสอบอีกครั้ง");
    }

    const itemsRes = await pool.query(
      `SELECT order_item_id, item_id, item_name, unit_price, quantity, total_price
       FROM shop_order_items WHERE order_id::text = $1::text`,
      [String(order.order_id)]
    );

    await pool.query(
      `UPDATE shipper_job_board SET merchant_scanned_at = NOW(), updated_at = NOW() WHERE job_id::text = $1::text`,
      [String(job.job_id)]
    );

    res.json({
      success: true,
      job,
      order,
      items: itemsRes.rows,
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 3. ร้านค้ายืนยันหน้าคนขับ + ติ๊ก Checkbox รายการสินค้าครบ + ถ่ายรูปส่งออเดอร์ให้ไรเดอร์
router.post("/delivery/merchant/handover", async (req, res) => {
  const { job_id, merchant_account_id, driver_verified, checked_items = [], handover_photo_url } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    if (!handover_photo_url) throw new Error("กรุณาถ่ายรูปหลักฐานการส่งมอบสินค้าให้ไรเดอร์");
    await client.query("BEGIN");

    const upd = await client.query(
      `UPDATE shipper_job_board
       SET status = 'MERCHANT_HANDED_OVER',
           merchant_verified_driver = $2,
           merchant_checked_items = $3::jsonb,
           merchant_handover_photo = $4,
           merchant_handover_at = NOW(),
           updated_at = NOW()
       WHERE job_id::text = $1::text
       RETURNING *`,
      [String(job_id), Boolean(driver_verified), JSON.stringify(checked_items), String(handover_photo_url)]
    );
    if (upd.rowCount === 0) throw new Error("ไม่พบงานจัดส่ง");
    const job = upd.rows[0];

    await client.query(
      `UPDATE shop_orders SET status = 'READY_FOR_PICKUP', updated_at = NOW() WHERE order_id::text = $1::text`,
      [String(job.ref_order_id)]
    );
    await client.query(
      `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
       VALUES ($1::uuid, 'PREPARING', 'READY_FOR_PICKUP', $2::uuid, 'MERCHANT', 'ร้านค้าตรวจสอบคนขับและถ่ายรูปส่งมอบสินค้าให้ไรเดอร์แล้ว')`,
      [String(job.ref_order_id), String(merchant_account_id)]
    );

    await client.query("COMMIT");
    res.json({ success: true, message: "บันทึกการส่งมอบสินค้าให้ไรเดอร์สำเร็จ", job });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// 3.5 ดึงข้อมูลตรวจรับสินค้าที่ร้านสำหรับไรเดอร์ (เลขคิว + เกินเวลาร้านกี่นาที + รายการสินค้า)
router.get("/delivery/shipper/pickup-details/:job_id", async (req, res) => {
  const { job_id } = req.params;
  const pool = getPool(req);
  try {
    const jRes = await pool.query(
      `SELECT * FROM shipper_job_board WHERE job_id::text = $1::text LIMIT 1`,
      [String(job_id)]
    );
    if (jRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบข้อมูลงานจัดส่ง" });
    }
    const job = jRes.rows[0];

    const ordRes = await pool.query(
      `SELECT o.*, to_jsonb(o) AS o_json, s.shop_name
       FROM shop_orders o
       JOIN shops s ON o.shop_id = s.shop_id
       WHERE o.order_id::text = $1::text
       LIMIT 1`,
      [String(job.ref_order_id)]
    );
    const order = ordRes.rows[0] || {};
    const oJson = order.o_json || {};

    const itemsRes = await pool.query(
      `SELECT order_item_id, item_id, item_name, unit_price, quantity, total_price
       FROM shop_order_items
       WHERE order_id::text = $1::text
       ORDER BY order_item_id ASC`,
      [String(job.ref_order_id)]
    );

    let feeCfg = {};
    try {
      const feeRes = await pool.query(
        `SELECT * FROM sys_shop_fee_settings ORDER BY setting_id ASC LIMIT 1`
      );
      feeCfg = feeRes.rows[0] || {};
    } catch {
      feeCfg = {};
    }

    const allowedPrepMinutes = Math.max(
      1,
      Number(oJson.sla_prep_minutes || feeCfg.sla_prep_minutes || 15)
    );

    const baseTimeRaw = oJson.accepted_at || order.created_at || job.created_at;
    const elapsedMinutes = baseTimeRaw
      ? Math.max(0, Math.floor((Date.now() - new Date(baseTimeRaw).getTime()) / 60000))
      : 0;
    const overdueMinutes = Math.max(0, elapsedMinutes - allowedPrepMinutes);

    let aheadQueueCount = 0;
    const queueNum = oJson.queue_number != null ? Number(oJson.queue_number) : null;
    if (order.shop_id && Number.isFinite(queueNum)) {
      try {
        const qRes = await pool.query(
          `SELECT COUNT(*)::int AS ahead_cnt
           FROM shop_orders
           WHERE shop_id::text = $1::text
             AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date
             AND NULLIF(to_jsonb(shop_orders)->>'queue_number', '')::int < $2
             AND status IN ('PENDING', 'ACCEPTED', 'PREPARING')`,
          [String(order.shop_id), queueNum]
        );
        aheadQueueCount = qRes.rows[0]?.ahead_cnt || 0;
      } catch {
        aheadQueueCount = 0;
      }
    }

    res.json({
      success: true,
      job,
      order,
      items: itemsRes.rows,
      queue_info: {
        queue_number: queueNum,
        ahead_count: aheadQueueCount,
        is_in_queue_order: aheadQueueCount === 0,
      },
      prep_timing: {
        allowed_prep_minutes: allowedPrepMinutes,
        elapsed_minutes: elapsedMinutes,
        overdue_minutes: overdueMinutes,
        is_overdue: overdueMinutes > 0,
      },
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== Helper: คำนวณรอบโอนเงินร้านค้า & บันทึกบัญชีแยกประเภท 4 ขั้นตอน ====================
function computeNextShopPayoutTime(schedule) {
  const nowUtc = new Date();
  const bkkOffsetMs = 7 * 60 * 60 * 1000;
  const nowBkk = new Date(nowUtc.getTime() + bkkOffsetMs);

  const cycle = String(schedule?.payout_cycle || "DAILY").toUpperCase();
  if (cycle === "INSTANT") {
    return { status: "PAID_INSTANT", scheduledAt: nowUtc };
  }

  const [hh, mm, ss] = String(schedule?.payout_time_bkk || "18:00:00")
    .split(":")
    .map((x) => Number(x || 0));

  const targetBkk = new Date(nowBkk.getTime());
  targetBkk.setUTCHours(hh, mm, ss, 0);

  if (cycle === "WEEKLY") {
    const targetDow = Number(schedule?.payout_day_of_week ?? 5); // ค่าเริ่มต้นวันศุกร์
    const curDow = targetBkk.getUTCDay();
    let addDays = (targetDow - curDow + 7) % 7;
    if (addDays === 0 && targetBkk.getTime() <= nowBkk.getTime()) {
      addDays = 7;
    }
    targetBkk.setUTCDate(targetBkk.getUTCDate() + addDays);
  } else {
    if (targetBkk.getTime() <= nowBkk.getTime()) {
      targetBkk.setUTCDate(targetBkk.getUTCDate() + 1);
    }
  }

  const scheduledUtc = new Date(targetBkk.getTime() - bkkOffsetMs);
  return { status: "PENDING_SCHEDULED", scheduledAt: scheduledUtc };
}

async function recordOrderSettlementLedger(client, { orderId, jobId }) {
  if (!orderId) return null;

  // ป้องกันการลงบัญชีซ้ำ
  const dup = await client.query(
    `SELECT 1 FROM order_settlement_ledger WHERE order_id::text = $1::text LIMIT 1`,
    [String(orderId)]
  );
  if (dup.rowCount > 0) return { alreadyRecorded: true };

  const ordRes = await client.query(
    `SELECT * FROM shop_orders WHERE order_id::text = $1::text LIMIT 1`,
    [String(orderId)]
  );
  if (ordRes.rowCount === 0) return null;
  const order = ordRes.rows[0];

  const jobRes = await client.query(
    `SELECT * FROM shipper_job_board
     WHERE ($1::text <> '' AND job_id::text = $1::text) OR ref_order_id::text = $2::text
     ORDER BY created_at DESC LIMIT 1`,
    [String(jobId || ""), String(orderId)]
  );
  const job = jobRes.rows[0] || {};

  // ดึงเงื่อนไขรอบโอนและ % GP ของร้านค้า (หรือค่าเริ่มต้นทั้งระบบ)
  const schedRes = await client.query(
    `SELECT * FROM shop_payout_schedules
     WHERE is_active = TRUE AND (shop_id::text = $1::text OR shop_id IS NULL)
     ORDER BY CASE WHEN shop_id IS NOT NULL THEN 1 ELSE 2 END ASC
     LIMIT 1`,
    [String(order.shop_id || "")]
  );
  const schedule = schedRes.rows[0] || {
    payout_cycle: "DAILY",
    payout_time_bkk: "18:00:00",
    gp_percent: 10,
    delivery_platform_fee_percent: 2,
  };

  const foodSubtotal = Number(order.subtotal_amount ?? job.item_collateral_amount ?? 0);
  const deliveryFee = Number(order.delivery_fee ?? 0);
  const grossOrderAmount = Number((foodSubtotal + deliveryFee).toFixed(2));

  const collateralReturn = Number(job.item_collateral_amount ?? foodSubtotal);
  const shipperEarning = Number(job.shipper_net_earning ?? 0);
  const totalShipperInstant = Number((collateralReturn + shipperEarning).toFixed(2));

  const gpPercent = Number(schedule.gp_percent ?? 10);
  const shopGpRevenue = Number(((foodSubtotal * gpPercent) / 100).toFixed(2));
  const shopNetPayout = Number(Math.max(0, foodSubtotal - shopGpRevenue).toFixed(2));

  const deliveryFeeRevenue = Number(Math.max(0, deliveryFee - shipperEarning).toFixed(2));
  const totalSystemRevenue = Number((shopGpRevenue + deliveryFeeRevenue).toFixed(2));

  const shipperAccountId = job.assigned_account_id ? String(job.assigned_account_id) : null;
  const shopId = order.shop_id ? String(order.shop_id) : null;
  const payoutTiming = computeNextShopPayoutTime(schedule);

  // 1. ปลดเงินพักเข้ากระเป๋าหลักเต็มยอดก่อนเสมอ
  await client.query(
    `INSERT INTO order_settlement_ledger
      (order_id, job_id, shop_id, shipper_account_id, entry_type, gross_amount, net_amount, payout_status, paid_out_at, note)
     VALUES ($1, $2, $3, $4, 'ESCROW_RELEASE_GROSS_IN', $5, $5, 'COMPLETED', NOW(), $6)`,
    [
      String(orderId),
      String(job.job_id || ""),
      shopId,
      shipperAccountId,
      grossOrderAmount,
      `ปลดเงินพัก Escrow เข้ากระเป๋าหลักเต็มยอด (ค่าสินค้า ฿${foodSubtotal} + ค่าส่ง ฿${deliveryFee})`,
    ]
  );

  // 2. โอนออกให้ไรเดอร์ทันที (คืนเงินประกัน + รายได้ค่าส่ง)
  await client.query(
    `INSERT INTO order_settlement_ledger
      (order_id, job_id, shop_id, shipper_account_id, entry_type, gross_amount, net_amount, payout_status, paid_out_at, note)
     VALUES ($1, $2, $3, $4, 'SHIPPER_INSTANT_PAYOUT', $5, $5, 'COMPLETED', NOW(), $6)`,
    [
      String(orderId),
      String(job.job_id || ""),
      shopId,
      shipperAccountId,
      totalShipperInstant,
      `โอนให้ไรเดอร์ทันที: คืนเงินประกัน ฿${collateralReturn} + รายได้ค่าส่ง ฿${shipperEarning}`,
    ]
  );

  // 3. แบ่งรอโอนให้ร้านค้าตามวัน/เวลาที่ตั้งค่าไว้หลังบ้าน
  await client.query(
    `INSERT INTO order_settlement_ledger
      (order_id, job_id, shop_id, shipper_account_id, entry_type, gross_amount, net_amount, shop_gp_revenue, payout_status, scheduled_payout_at, paid_out_at, note)
     VALUES ($1, $2, $3, $4, 'SHOP_PAYOUT_SCHEDULED', $5, $6, $7, $8, $9, $10, $11)`,
    [
      String(orderId),
      String(job.job_id || ""),
      shopId,
      shipperAccountId,
      foodSubtotal,
      shopNetPayout,
      shopGpRevenue,
      payoutTiming.status,
      payoutTiming.scheduledAt,
      payoutTiming.status === "PAID_INSTANT" ? new Date() : null,
      `ส่วนแบ่งร้านค้าสุทธิ ฿${shopNetPayout} (หัก GP ${gpPercent}% = ฿${shopGpRevenue}) • รอบโอน: ${schedule.payout_cycle}`,
    ]
  );

  // 4. แยกรายได้ระบบสุทธิวันต่อวัน
  await client.query(
    `INSERT INTO order_settlement_ledger
      (order_id, job_id, shop_id, shipper_account_id, entry_type, gross_amount, net_amount, shop_gp_revenue, delivery_fee_revenue, payout_status, paid_out_at, note)
     VALUES ($1, $2, $3, $4, 'SYSTEM_REVENUE_DAILY', $5, $6, $7, $8, 'COMPLETED', NOW(), $9)`,
    [
      String(orderId),
      String(job.job_id || ""),
      shopId,
      shipperAccountId,
      grossOrderAmount,
      totalSystemRevenue,
      shopGpRevenue,
      deliveryFeeRevenue,
      `รายได้ระบบสุทธิ ฿${totalSystemRevenue} (GP ร้านค้า ฿${shopGpRevenue} + ส่วนต่างค่าส่ง ฿${deliveryFeeRevenue})`,
    ]
  );

  return {
    grossOrderAmount,
    totalShipperInstant,
    shopNetPayout,
    shopPayoutStatus: payoutTiming.status,
    shopScheduledAt: payoutTiming.scheduledAt,
    totalSystemRevenue,
  };
}

// 4. ไรเดอร์ตรวจรับสินค้าที่ร้าน (ติ๊กรายการครบ + เซลฟี่ยืนยัน) -> สร้าง Code ลับส่งให้ลูกค้า + เริ่มนับเวลาจัดส่ง
router.post("/delivery/shipper/pickup-selfie", async (req, res) => {
  const {
    job_id,
    account_id,
    selfie_photo_url,
    map_estimated_minutes,
    checked_items = [],
    pickup_overdue_minutes = 0,
  } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    if (!selfie_photo_url) throw new Error("กรุณาถ่ายรูปเซลฟี่คู่กับสินค้าก่อนออกเดินทาง");

    await pool.query(`
      ALTER TABLE shipper_job_board
      ADD COLUMN IF NOT EXISTS dropoff_verify_code VARCHAR(16),
      ADD COLUMN IF NOT EXISTS shipper_checked_items JSONB,
      ADD COLUMN IF NOT EXISTS shipper_pickup_photo_url TEXT,
      ADD COLUMN IF NOT EXISTS pickup_overdue_minutes INT DEFAULT 0
    `);

    await client.query("BEGIN");

    const jRes = await client.query(
      `SELECT j.*, to_jsonb(j) AS j_json, to_jsonb(o) AS o_json, o.order_id
       FROM shipper_job_board j
       LEFT JOIN shop_orders o ON j.ref_order_id::text = o.order_id::text
       WHERE j.job_id::text = $1::text AND j.assigned_account_id::text = $2::text
       FOR UPDATE OF j`,
      [String(job_id), String(account_id)]
    );
    if (jRes.rowCount === 0) throw new Error("ไม่พบงานของคุณ");
    const job = jRes.rows[0];

    const baseMapMin = Math.max(
      1,
      Number(map_estimated_minutes || job.o_json?.estimated_travel_minutes || 10)
    );
    const totalAllowedMin = baseMapMin + 5;
    const secretDeliveryCode =
      String(job.j_json?.dropoff_verify_code || "").trim() ||
      String(Math.floor(100000 + Math.random() * 900000));

    const upd = await client.query(
      `UPDATE shipper_job_board
       SET status = 'PICKED_UP',
           shipper_pickup_selfie = $2,
           shipper_pickup_photo_url = $2,
           shipper_checked_items = $3::jsonb,
           pickup_overdue_minutes = $4,
           dropoff_verify_code = $5,
           shipper_pickup_at = NOW(),
           delivery_deadline_at = NOW() + ($6 || ' minutes')::interval,
           updated_at = NOW()
       WHERE job_id::text = $1::text
       RETURNING *`,
      [
        String(job_id),
        String(selfie_photo_url),
        JSON.stringify(Array.isArray(checked_items) ? checked_items : []),
        Math.max(0, Number(pickup_overdue_minutes || 0)),
        secretDeliveryCode,
        String(totalAllowedMin),
      ]
    );

    if (job.ref_order_id) {
      await client.query(
        `UPDATE shop_orders SET status = 'DELIVERING', updated_at = NOW() WHERE order_id::text = $1::text`,
        [String(job.ref_order_id)]
      );
      const overdueNote =
        Number(pickup_overdue_minutes) > 0
          ? ` (ร้านเตรียมสินค้าเกินเวลา ${pickup_overdue_minutes} นาที)`
          : " (รับตามกำหนดเวลา)";
      await client.query(
        `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
         VALUES ($1::uuid, 'READY_FOR_PICKUP', 'DELIVERING', $2::uuid, 'SHIPPER', $3)`,
        [
          String(job.ref_order_id),
          String(account_id),
          `ไรเดอร์ตรวจรับสินค้าครบ ${Array.isArray(checked_items) ? checked_items.length : 0} รายการ + เซลฟี่ยืนยันแล้ว${overdueNote} • ส่งรหัสลับรับสินค้าให้ลูกค้าแล้ว`,
        ]
      );
    }

    await client.query("COMMIT");
    res.json({
      success: true,
      message: `ตรวจรับสินค้าสำเร็จ! ส่งข้อมูลผู้ส่งและรหัสลับรับสินค้าให้ลูกค้าแล้ว (เวลาจัดส่ง ${totalAllowedMin} นาที)`,
      job: upd.rows[0],
      dropoff_verify_code: secretDeliveryCode,
      total_allowed_minutes: totalAllowedMin,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// 5. บันทึกพิกัด GPS เรียลไทม์ระหว่างส่ง + ตรวจจับรถหยุดนิ่งผิดปกติ (หลักฐานเจตนาช้า)
router.post("/delivery/shipper/location", async (req, res) => {
  const { job_id, account_id, lat, lng, speed_kmh = 0 } = req.body || {};
  const pool = getPool(req);
  try {
    if (!job_id || !account_id || !lat || !lng) {
      return res.status(400).json({ success: false, message: "ข้อมูลพิกัดไม่ครบ" });
    }
    const lastRes = await pool.query(
      `SELECT lat, lng FROM shipper_job_gps_logs WHERE job_id::text = $1::text ORDER BY recorded_at DESC LIMIT 1`,
      [String(job_id)]
    );
    let isStationary = false;
    if (lastRes.rowCount > 0) {
      const movedMeters = calcDistanceMeters(lastRes.rows[0].lat, lastRes.rows[0].lng, lat, lng);
      if (movedMeters < 15 && Number(speed_kmh) < 3) isStationary = true;
    }

    await pool.query(
      `INSERT INTO shipper_job_gps_logs (job_id, account_id, lat, lng, speed_kmh, is_stationary)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)`,
      [String(job_id), String(account_id), Number(lat), Number(lng), Number(speed_kmh), isStationary]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 6. ฝั่งลูกค้าเลือกวิธีรับสินค้า ("รับด้วยตนเอง" หรือ "ฝากวาง" + ยืนยัน PIN บัญชี + ประเมินดาวล่วงหน้า + ฝังรหัสรับสินค้าในโน้ต)
router.post("/delivery/buyer/preference", async (req, res) => {
  const {
    job_id,
    order_id,
    buyer_account_id,
    delivery_mode,
    drop_note = "",
    account_pin,
    pre_rating = 5,
    pre_review_note = "",
    auto_accept_on_photo = false,
  } = req.body || {};
  const pool = getPool(req);
  try {
    const mode = delivery_mode === "LEAVE_AT_DROP" ? "LEAVE_AT_DROP" : "HAND_TO_ME";

    if (mode === "LEAVE_AT_DROP") {
      if (!account_pin || String(account_pin).trim().length !== 6) {
        throw new Error("กรุณากดรหัส PIN บัญชี 6 หลักเพื่อยืนยันตัวตนก่อนเลือกฝากวาง");
      }
      if (buyer_account_id) {
        const pinCheck = await pool.query(
          `SELECT
             COALESCE(
               NULLIF(to_jsonb(ua)->>'pin_code', ''),
               NULLIF(to_jsonb(ua)->>'wallet_pin', ''),
               NULLIF(to_jsonb(ua)->>'transaction_pin', ''),
               NULLIF(to_jsonb(w)->>'pin_code', ''),
               NULLIF(to_jsonb(w)->>'wallet_pin', '')
             ) AS saved_pin
           FROM user_accounts ua
           LEFT JOIN wallets w ON w.account_id = ua.account_id
           WHERE ua.account_id::text = $1::text
           LIMIT 1`,
          [String(buyer_account_id)]
        );
        const savedPin = String(pinCheck.rows[0]?.saved_pin || "").trim();
        const inputPin = String(account_pin).trim();
        if (savedPin && savedPin.length === 6 && savedPin !== inputPin) {
          throw new Error("รหัส PIN บัญชีไม่ถูกต้อง กรุณาลองใหม่อีกครั้ง");
        }
      }
    }

    const upd = await pool.query(
      `UPDATE shipper_job_board
       SET buyer_delivery_mode = $1,
           buyer_drop_note = $2,
           buyer_preference_updated_at = NOW(),
           updated_at = NOW()
       WHERE ($3::text IS NOT NULL AND job_id::text = $3::text)
          OR ($4::text IS NOT NULL AND ref_order_id::text = $4::text)
       RETURNING *`,
      [mode, String(drop_note || ""), job_id ? String(job_id) : null, order_id ? String(order_id) : null]
    );
    if (upd.rowCount === 0) throw new Error("ไม่พบงานจัดส่งของออเดอร์นี้");
    const updatedJob = upd.rows[0];

    // บันทึกหลักฐานการยืนยัน PIN + ประเมินดาวล่วงหน้าไว้ในประวัติสถานะออเดอร์
    if (mode === "LEAVE_AT_DROP" && updatedJob.ref_order_id) {
      const safeRating = Math.min(5, Math.max(1, Number(pre_rating || 5)));
      const consentTag = `[BUYER_PIN_LEAVE_AT_DROP|AUTO_ACCEPT:${auto_accept_on_photo ? "1" : "1"}|RATING:${safeRating}|REVIEW:${String(pre_review_note || "").replace(/\|/g, " ")}]`;
      await pool.query(
        `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
         VALUES ($1::uuid, 'DELIVERING', 'DELIVERING', $2::uuid, 'BUYER', $3)`,
        [
          String(updatedJob.ref_order_id),
          buyer_account_id ? String(buyer_account_id) : null,
          `${consentTag} ลูกค้ายืนยัน PIN ฝากวางสินค้าและให้ ${safeRating} ดาวล่วงหน้า: ${drop_note}`,
        ]
      );
    }

    res.json({
      success: true,
      message:
        mode === "LEAVE_AT_DROP"
          ? "ยืนยัน PIN บัญชีและฝังรหัสรับสินค้าลงในโน้ตให้ไรเดอร์เรียบร้อยแล้ว!"
          : "แจ้งคนขับว่าจะรับด้วยตนเองเรียบร้อยแล้ว",
      job: updatedJob,
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 7. ไรเดอร์ถึงที่หมาย -> ถ่ายรูปส่งสินค้า (รองรับทั้ง /delivery/shipper/dropoff และ /shipper/jobs/:job_id/drop-off)
async function handleShipperDropoff(req, res) {
  const jobIdParam = req.params?.job_id || req.body?.job_id;
  const {
    account_id,
    dropoff_photo_url,
    dropoff_note = "",
    delivery_mode,
    verified_pin,
  } = req.body || {};

  const pool = getPool(req);
  const client = await pool.connect();
  try {
    if (!dropoff_photo_url) throw new Error("กรุณาถ่ายรูปจุดส่งมอบสินค้าก่อนกดจบงาน");
    await client.query("BEGIN");

    const jRes = await client.query(
      `SELECT j.*, to_jsonb(j) AS j_json
       FROM shipper_job_board j
       WHERE j.job_id::text = $1::text
         AND ($2::text = '' OR j.assigned_account_id::text = $2::text)
       FOR UPDATE`,
      [String(jobIdParam), String(account_id || "")]
    );
    if (jRes.rowCount === 0) throw new Error("ไม่พบงานของคุณ");
    const job = jRes.rows[0];

    const effectiveMode = job.buyer_delivery_mode || "HAND_TO_ME";
    const expectedPin = String(
      job.j_json?.dropoff_verify_code || job.pickup_verify_code || ""
    ).trim();

    if (effectiveMode === "LEAVE_AT_DROP" && verified_pin && expectedPin) {
      if (String(verified_pin).trim() !== expectedPin) {
        throw new Error("รหัส PIN 6 หลักไม่ถูกต้อง กรุณาตรวจสอบรหัสในโน้ตของลูกค้าอีกครั้ง");
      }
    }

    const nowMs = Date.now();
    const deadlineMs = job.delivery_deadline_at ? new Date(job.delivery_deadline_at).getTime() : nowMs;
    const diffMinutes = Math.round((deadlineMs - nowMs) / 60000);

    // ตรวจสอบว่าลูกค้าได้ยืนยัน PIN บัญชีเพื่อฝากวางและให้ดาวล่วงหน้าไว้แล้วหรือไม่
    let preAcceptedConsent = null;
    if (job.ref_order_id) {
      const consentRes = await client.query(
        `SELECT note FROM shop_order_status_logs
         WHERE order_id::text = $1::text AND note LIKE '%[BUYER_PIN_LEAVE_AT_DROP%'
         ORDER BY created_at DESC LIMIT 1`,
        [String(job.ref_order_id)]
      );
      if (consentRes.rowCount > 0) {
        const rawLog = String(consentRes.rows[0].note || "");
        const rMatch = rawLog.match(/RATING:(\d)/);
        const revMatch = rawLog.match(/REVIEW:([^\]]*)/);
        preAcceptedConsent = {
          rating: rMatch ? Number(rMatch[1]) : 5,
          reviewNote: revMatch ? revMatch[1].trim() : "",
        };
      }
    }

    const shouldInstantComplete =
      effectiveMode === "LEAVE_AT_DROP" &&
      Boolean(preAcceptedConsent || String(job.buyer_drop_note || "").includes("[รหัสรับสินค้า:"));

    const upd = await client.query(
      `UPDATE shipper_job_board
       SET status = 'DELIVERED_PENDING_CONFIRM',
           shipper_dropoff_photo = $2,
           shipper_dropoff_at = NOW(),
           delivery_time_diff_minutes = $3,
           buyer_confirm_deadline_at = NOW() + INTERVAL '5 minutes',
           updated_at = NOW()
       WHERE job_id::text = $1::text
       RETURNING *`,
      [String(job.job_id), String(dropoff_photo_url), diffMinutes]
    );

    if (job.ref_order_id) {
      await client.query(
        `UPDATE shop_orders SET status = 'DELIVERED', updated_at = NOW() WHERE order_id::text = $1::text`,
        [String(job.ref_order_id)]
      );
      const timeLabel =
        diffMinutes >= 0 ? `ส่งก่อนกำหนด ${diffMinutes} นาที` : `ส่งช้ากว่ากำหนด ${Math.abs(diffMinutes)} นาที`;
      await client.query(
        `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
         VALUES ($1::uuid, 'DELIVERING', 'DELIVERED', $2::uuid, 'SHIPPER', $3)`,
        [
          String(job.ref_order_id),
          String(job.assigned_account_id || account_id),
          `ไรเดอร์ส่งสินค้าถึงที่หมายพร้อมถ่ายรูปแล้ว (${timeLabel}) ${dropoff_note ? `• ${dropoff_note}` : ""}`,
        ]
      );
    }

    let finalJob = upd.rows[0];
    let settlement = null;

    // หากลูกค้ากดยืนยัน PIN ฝากวางและให้ดาวล่วงหน้าแล้ว -> ปิดงานสมบูรณ์ & โอนเงินไรเดอร์ทันที!
    if (shouldInstantComplete) {
      finalJob = await finalizeJobAndPayout(client, {
        jobId: job.job_id,
        confirmType: "BUYER_PIN_LEAVE_AT_DROP",
        rating: preAcceptedConsent?.rating || 5,
        reviewNote: preAcceptedConsent?.reviewNote || dropoff_note || "",
      });
      settlement = await recordOrderSettlementLedger(client, {
        orderId: job.ref_order_id,
        jobId: job.job_id,
      });
    }

    await client.query("COMMIT");
    res.json({
      success: true,
      job: finalJob,
      settlement,
      delivery_time_diff_minutes: diffMinutes,
      message: shouldInstantComplete
        ? "ปิดงานฝากวางสมบูรณ์ทันที! ระบบคืนเงินประกันและโอนรายได้ค่าส่งเข้ากระเป๋าคุณเรียบร้อยแล้ว"
        : "บันทึกภาพหลักฐานส่งมอบสินค้าแล้ว รอลูกค้ายืนยันภายใน 5 นาที",
      timing_text:
        diffMinutes >= 0
          ? `ส่งตรงเวลา (ก่อนกำหนด ${diffMinutes} นาที)`
          : `ส่งเกินเวลา ${Math.abs(diffMinutes)} นาที`,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
}

router.post("/delivery/shipper/dropoff", handleShipperDropoff);
router.post("/shipper/jobs/:job_id/drop-off", handleShipperDropoff);

// 8. ลูกค้ากดยืนยันรับสินค้า + ให้รีวิวดาว -> โอนเงินไรเดอร์ทันที + ตั้งรอบจ่ายเงินร้านค้า + บันทึกรายได้ระบบรายวัน
router.post("/delivery/buyer/confirm", async (req, res) => {
  const { job_id, order_id, rating = 5, review_note = "" } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const findRes = await client.query(
      `SELECT job_id, ref_order_id FROM shipper_job_board
       WHERE ($1::text IS NOT NULL AND job_id::text = $1::text)
          OR ($2::text IS NOT NULL AND ref_order_id::text = $2::text)
       LIMIT 1`,
      [job_id ? String(job_id) : null, order_id ? String(order_id) : null]
    );
    if (findRes.rowCount === 0) throw new Error("ไม่พบข้อมูลงานจัดส่ง");

    const completedJob = await finalizeJobAndPayout(client, {
      jobId: findRes.rows[0].job_id,
      confirmType: "BUYER_MANUAL",
      rating,
      reviewNote: review_note,
    });

    const settlement = await recordOrderSettlementLedger(client, {
      orderId: findRes.rows[0].ref_order_id || order_id,
      jobId: findRes.rows[0].job_id,
    });

    await client.query("COMMIT");
    res.json({
      success: true,
      message: "ยืนยันรับสินค้าและให้คะแนนเรียบร้อยแล้ว ระบบโอนค่าส่งให้คนขับทันที",
      job: completedJob,
      settlement,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// 9. กรณีส่งเกินเวลามากกว่า 5 นาที: ลูกค้าใช้สิทธิ์ปฏิเสธรับ + ตรวจหลักฐาน GPS เจตนาช้าจริง -> หักเงินประกันไรเดอร์คืนลูกค้า
router.post("/delivery/buyer/reject-late", async (req, res) => {
  const { job_id, order_id, reason = "ส่งสินค้าล่าช้าเกิน 5 นาที" } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const jRes = await client.query(
      `SELECT j.*, o.total_amount, o.subtotal_amount, o.buyer_account_id, o.order_no
       FROM shipper_job_board j
       JOIN shop_orders o ON j.ref_order_id = o.order_id
       WHERE ($1::text IS NOT NULL AND j.job_id::text = $1::text)
          OR ($2::text IS NOT NULL AND j.ref_order_id::text = $2::text)
       FOR UPDATE`,
      [job_id ? String(job_id) : null, order_id ? String(order_id) : null]
    );
    if (jRes.rowCount === 0) throw new Error("ไม่พบข้อมูลงานจัดส่ง");
    const job = jRes.rows[0];

    const diffMin = Number(job.delivery_time_diff_minutes || 0);
    if (diffMin >= -5) {
      throw new Error("ยังไม่เกินเวลา 5 นาทีตามเงื่อนไข ไม่สามารถปฏิเสธรับด้วยเหตุผลส่งช้าได้");
    }

    const gpsStat = await client.query(
      `SELECT COUNT(*)::int AS total_pts,
              COUNT(*) FILTER (WHERE is_stationary = TRUE)::int AS stationary_pts
       FROM shipper_job_gps_logs WHERE job_id::text = $1::text`,
      [String(job.job_id)]
    );
    const totalPts = gpsStat.rows[0]?.total_pts || 0;
    const stationaryPts = gpsStat.rows[0]?.stationary_pts || 0;
    const intentionalSlow = totalPts === 0 || stationaryPts / totalPts >= 0.4;

    if (!intentionalSlow) {
      await client.query(
        `UPDATE shipper_job_board
         SET late_dispute_status = 'UNDER_REVIEW',
             late_dispute_reason = $2,
             updated_at = NOW()
         WHERE job_id::text = $1::text`,
        [String(job.job_id), String(reason)]
      );
      await client.query("COMMIT");
      return res.json({
        success: true,
        dispute_status: "UNDER_REVIEW",
        message: "บันทึกคำร้องปฏิเสธรับแล้ว ระบบกำลังตรวจสอบหลักฐานพิกัด GPS ของผู้ส่ง",
      });
    }

    const penalty = Math.min(
      Number(job.item_collateral_amount || 0),
      Number(job.subtotal_amount || job.total_amount || 0)
    );

    if (job.assigned_account_id && penalty > 0) {
      await client.query(
        `UPDATE wallets
         SET locked_balance = GREATEST(0, COALESCE(locked_balance, 0) - $1), updated_at = NOW()
         WHERE account_id::text = $2::text`,
        [penalty, String(job.assigned_account_id)]
      );
    }

    const buyerW = await client.query(
      `SELECT wallet_id, balance, COALESCE(locked_balance, 0) AS locked_balance
       FROM wallets WHERE account_id::text = $1::text LIMIT 1 FOR UPDATE`,
      [String(job.buyer_account_id)]
    );
    if (buyerW.rowCount > 0) {
      const bw = buyerW.rows[0];
      const refundAmt = Number(job.total_amount || 0);
      const balBefore = Number(bw.balance || 0);
      const balAfter = Number((balBefore + refundAmt).toFixed(2));
      const newLocked = Math.max(0, Number((Number(bw.locked_balance || 0) - refundAmt).toFixed(2)));

      await client.query(
        `UPDATE wallets SET balance = $1, locked_balance = $2, updated_at = NOW() WHERE wallet_id::text = $3::text`,
        [balAfter, newLocked, String(bw.wallet_id)]
      );
     await client.query(
        `INSERT INTO wallet_transactions (
            wallet_id, account_id, tx_ref, tx_type, direction,
            amount, balance_before, balance_after,
            reference_type, reference_id, counterparty_name, description, status, created_by
         ) VALUES ($1,$2,$3,'LATE_DELIVERY_REFUND','IN',$4,$5,$6,'SHOP_ORDER',$7,'ประกันส่งช้า Banrao',$8,'COMPLETED',$9)`,
        [
          String(bw.wallet_id),
          String(job.buyer_account_id),
          `REFUND-LATE-${job.order_no}`,
          refundAmt,
          balBefore,
          balAfter,
          String(job.ref_order_id),
          `คืนเงินเต็มจำนวนกรณีส่งช้าเกิน 5 นาที ออเดอร์ #${job.order_no}`,
          String(job.buyer_account_id),
        ]
      );
    }

    await client.query(
      `UPDATE shipper_job_board
       SET status = 'CANCELLED_LATE_PENALTY',
           collateral_status = 'FORFEITED_TO_BUYER',
           late_dispute_status = 'PENALTY_APPLIED',
           late_dispute_reason = $2,
           late_penalty_amount = $3,
           updated_at = NOW()
       WHERE job_id::text = $1::text`,
      [String(job.job_id), String(reason), penalty]
    );

    await client.query(
      `UPDATE shop_orders SET status = 'CANCELLED_LATE', escrow_status = 'REFUNDED', updated_at = NOW()
       WHERE order_id::text = $1::text`,
      [String(job.ref_order_id)]
    );

    if (job.assigned_account_id) {
      await client.query(
        `INSERT INTO delivery_behavior_metrics (
            account_id, shipper_late_count, shipper_intentional_late_count, updated_at
         ) VALUES ($1::uuid, 1, 1, NOW())
         ON CONFLICT (account_id) DO UPDATE SET
            shipper_late_count = delivery_behavior_metrics.shipper_late_count + 1,
            shipper_intentional_late_count = delivery_behavior_metrics.shipper_intentional_late_count + 1,
            updated_at = NOW()`,
        [String(job.assigned_account_id)]
      );
    }

    await client.query("COMMIT");
    res.json({
      success: true,
      message: "ดำเนินการคืนเงินเต็มจำนวนให้ลูกค้า และหักค่าปรับประกันสินค้าจากผู้ส่งเรียบร้อยแล้ว",
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// 10. ดูข้อมูลติดตามสถานะออเดอร์แบบเรียลไทม์ (ส่งรูปโปรไฟล์ล่าสุดลูกค้า + คนขับ + พิกัดสด)
router.get("/delivery/track/:order_id", async (req, res) => {
  const pool = getPool(req);
  try {
    const ordRes = await pool.query(
      `SELECT o.*,
              s.shop_name, s.lat AS shop_lat, s.lng AS shop_lng,
              COALESCE(
                NULLIF(TRIM(CONCAT(COALESCE(to_jsonb(bup)->>'first_name', ''), ' ', COALESCE(to_jsonb(bup)->>'last_name', ''))), ''),
                NULLIF(to_jsonb(o)->>'buyer_name', ''),
                'ลูกค้าบ้านเรา'
              ) AS buyer_name,
              COALESCE(
                NULLIF(to_jsonb(o)->>'buyer_phone', ''),
                bua.username_phone,
                ''
              ) AS buyer_phone,
              COALESCE(
                NULLIF(to_jsonb(bup)->>'profile_image', ''),
                NULLIF(to_jsonb(bup)->>'profile_image_url', ''),
                NULLIF(to_jsonb(bup)->>'avatar_url', ''),
                NULLIF(to_jsonb(bup)->>'photo_url', ''),
                NULLIF(to_jsonb(bua)->>'avatar_url', ''),
                ''
              ) AS buyer_avatar,
              bm.buyer_total_orders, bm.buyer_leave_at_drop_count, bm.buyer_auto_accept_count
       FROM shop_orders o
       JOIN shops s ON o.shop_id = s.shop_id
       LEFT JOIN user_accounts bua ON o.buyer_account_id::text = bua.account_id::text
       LEFT JOIN user_profiles bup ON bua.profile_id::text = bup.profile_id::text
       LEFT JOIN delivery_behavior_metrics bm ON o.buyer_account_id::text = bm.account_id::text
       WHERE o.order_id::text = $1::text LIMIT 1`,
      [String(req.params.order_id)]
    );
    if (ordRes.rowCount === 0) return res.status(404).json({ success: false, message: "ไม่พบคำสั่งซื้อ" });

    const jobRes = await pool.query(
      `SELECT j.*,
              COALESCE(
                NULLIF(to_jsonb(sp)->>'full_name', ''),
                NULLIF(TRIM(CONCAT(COALESCE(to_jsonb(sp)->>'first_name', ''), ' ', COALESCE(to_jsonb(sp)->>'last_name', ''))), ''),
                NULLIF(TRIM(CONCAT(COALESCE(to_jsonb(sup)->>'first_name', ''), ' ', COALESCE(to_jsonb(sup)->>'last_name', ''))), ''),
                'ไรเดอร์บ้านเรา'
              ) AS shipper_name,
              COALESCE(NULLIF(to_jsonb(sp)->>'phone', ''), NULLIF(to_jsonb(sua)->>'username_phone', ''), '') AS shipper_phone,
              COALESCE(NULLIF(to_jsonb(sp)->>'license_plate', ''), NULLIF(to_jsonb(sp)->>'vehicle_plate', ''), '-') AS vehicle_plate,
              COALESCE(NULLIF(to_jsonb(sp)->>'license_plate', ''), NULLIF(to_jsonb(sp)->>'vehicle_plate', ''), '-') AS license_plate,
              COALESCE(to_jsonb(sp)->>'vehicle_brand', '') AS vehicle_brand,
              COALESCE(to_jsonb(sp)->>'vehicle_model', '') AS vehicle_model,
              COALESCE(to_jsonb(sp)->>'vehicle_color', '') AS vehicle_color,
              COALESCE(
                NULLIF(to_jsonb(sp)->>'avatar_url', ''),
                NULLIF(to_jsonb(sp)->>'face_photo_url', ''),
                NULLIF(to_jsonb(sp)->>'selfie_url', ''),
                NULLIF(to_jsonb(sp)->>'profile_photo_url', ''),
                NULLIF(to_jsonb(sup)->>'profile_image', ''),
                NULLIF(to_jsonb(sup)->>'profile_image_url', ''),
                NULLIF(to_jsonb(sup)->>'avatar_url', ''),
                NULLIF(to_jsonb(sup)->>'photo_url', ''),
                NULLIF(to_jsonb(j)->>'shipper_pickup_selfie', ''),
                NULLIF(to_jsonb(sp)->>'vehicle_photo_url', ''),
                ''
              ) AS shipper_avatar_url,
              COALESCE(
                NULLIF(to_jsonb(sp)->>'face_photo_url', ''),
                NULLIF(to_jsonb(sp)->>'selfie_url', ''),
                NULLIF(to_jsonb(sp)->>'avatar_url', ''),
                NULLIF(to_jsonb(sup)->>'profile_image', ''),
                ''
              ) AS shipper_photo_url,
              COALESCE(
                NULLIF(to_jsonb(sp)->>'vehicle_photo_url', ''),
                NULLIF(to_jsonb(sp)->>'car_photo_url', ''),
                NULLIF(to_jsonb(sp)->>'bike_photo_url', ''),
                ''
              ) AS vehicle_photo_url,
              sm.shipper_total_deliveries, sm.shipper_on_time_count, sm.shipper_late_count,
              sm.shipper_rating_sum, sm.shipper_rating_count
       FROM shipper_job_board j
       LEFT JOIN shipper_profiles sp
         ON (j.assigned_account_id IS NOT NULL AND sp.account_id::text = j.assigned_account_id::text)
         OR (j.assigned_shipper_id IS NOT NULL AND sp.shipper_id::text = j.assigned_shipper_id::text)
       LEFT JOIN user_accounts sua ON sua.account_id::text = COALESCE(j.assigned_account_id::text, sp.account_id::text)
       LEFT JOIN user_profiles sup ON sup.profile_id::text = sua.profile_id::text
       LEFT JOIN delivery_behavior_metrics sm ON j.assigned_account_id::text = sm.account_id::text
       WHERE j.ref_order_id::text = $1::text
       ORDER BY j.created_at DESC LIMIT 1`,
      [String(req.params.order_id)]
    );

    let latestGps = null;
    let safeJob = jobRes.rows[0] || null;
    if (safeJob) {
      const gpsRes = await pool.query(
        `SELECT lat, lng, speed_kmh, recorded_at FROM shipper_job_gps_logs
         WHERE job_id::text = $1::text ORDER BY recorded_at DESC LIMIT 1`,
        [String(safeJob.job_id)]
      );
      latestGps = gpsRes.rows[0] || null;

      // ส่งรหัสลับรับสินค้า 6 หลักให้ลูกค้าเห็นเมื่อไรเดอร์ตรวจรับสินค้าที่ร้านเรียบร้อยแล้วเท่านั้น
      const isPickedUpFromShop = ["PICKED_UP", "DELIVERED_PENDING_CONFIRM", "COMPLETED"].includes(
        String(safeJob.status || "")
      );
      if (!isPickedUpFromShop) {
        safeJob = {
          ...safeJob,
          dropoff_verify_code: null,
          pickup_verify_code: null,
        };
      }
    }

    let orderItems = [];
    try {
      const itemsRes = await pool.query(
        `SELECT order_item_id, item_id, item_name, unit_price, quantity, total_price
         FROM shop_order_items WHERE order_id::text = $1::text`,
        [String(req.params.order_id)]
      );
      orderItems = itemsRes.rows;
    } catch {
      orderItems = [];
    }

    res.json({
      success: true,
      order: ordRes.rows[0],
      items: orderItems,
      job: safeJob,
      latest_gps: latestGps,
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 11. รายงานสรุปรายได้ระบบ การกระจายเงินแยกวันต่อวัน + รายการย่อยรายออเดอร์ (เวลาไทย Asia/Bangkok)
router.get("/admin/finance/daily-revenue", async (req, res) => {
  const { start_date, end_date, shop_id } = req.query || {};
  const pool = getPool(req);
  try {
    // (1) สรุปรายวันแยกตามวันที่เวลาไทย
    const dailyRes = await pool.query(
      `SELECT
         l.revenue_date_bkk::text AS date_bkk,
         COUNT(DISTINCT l.order_id) AS total_orders,
         COALESCE(SUM(CASE WHEN l.entry_type = 'ESCROW_RELEASE_GROSS_IN' THEN l.gross_amount ELSE 0 END), 0) AS total_gross_in,
         COALESCE(SUM(CASE WHEN l.entry_type = 'SHIPPER_INSTANT_PAYOUT' THEN l.net_amount ELSE 0 END), 0) AS total_shipper_paid_instant,
         COALESCE(SUM(CASE WHEN l.entry_type = 'SHOP_PAYOUT_SCHEDULED' THEN l.net_amount ELSE 0 END), 0) AS total_shop_payout,
         COALESCE(SUM(CASE WHEN l.entry_type = 'SHOP_PAYOUT_SCHEDULED' AND l.payout_status = 'PENDING_SCHEDULED' THEN l.net_amount ELSE 0 END), 0) AS shop_pending_payout,
         COALESCE(SUM(CASE WHEN l.entry_type = 'SHOP_PAYOUT_SCHEDULED' AND l.payout_status IN ('COMPLETED', 'PAID_INSTANT') THEN l.net_amount ELSE 0 END), 0) AS shop_paid_payout,
         COALESCE(SUM(CASE WHEN l.entry_type = 'SYSTEM_REVENUE_DAILY' THEN l.shop_gp_revenue ELSE 0 END), 0) AS system_gp_revenue,
         COALESCE(SUM(CASE WHEN l.entry_type = 'SYSTEM_REVENUE_DAILY' THEN l.delivery_fee_revenue ELSE 0 END), 0) AS system_delivery_revenue,
         COALESCE(SUM(CASE WHEN l.entry_type = 'SYSTEM_REVENUE_DAILY' THEN l.net_amount ELSE 0 END), 0) AS total_system_revenue
       FROM order_settlement_ledger l
       WHERE ($1::date IS NULL OR l.revenue_date_bkk >= $1::date)
         AND ($2::date IS NULL OR l.revenue_date_bkk <= $2::date)
         AND ($3::text IS NULL OR l.shop_id::text = $3::text)
       GROUP BY l.revenue_date_bkk
       ORDER BY l.revenue_date_bkk DESC`,
      [start_date || null, end_date || null, shop_id || null]
    );

    // (2) รายการเดินบัญชีรายออเดอร์ (แยกให้เห็นครบทั้ง เงินเข้าเต็มยอด / โอนไรเดอร์ทันที / รอโอนร้าน / รายได้ระบบ)
    const entriesRes = await pool.query(
      `SELECT
         l.*,
         l.revenue_date_bkk::text AS date_bkk,
         o.order_no,
         s.shop_name,
         j.job_no,
         COALESCE(j.item_collateral_amount, 0) AS shipper_collateral_amount,
         COALESCE(j.shipper_net_earning, 0) AS shipper_net_earning_only
       FROM order_settlement_ledger l
       LEFT JOIN shop_orders o ON o.order_id::text = l.order_id::text
       LEFT JOIN shops s ON s.shop_id::text = l.shop_id::text
       LEFT JOIN shipper_job_board j ON j.job_id::text = l.job_id::text
       WHERE ($1::date IS NULL OR l.revenue_date_bkk >= $1::date)
         AND ($2::date IS NULL OR l.revenue_date_bkk <= $2::date)
         AND ($3::text IS NULL OR l.shop_id::text = $3::text)
       ORDER BY l.created_at DESC
       LIMIT 200`,
      [start_date || null, end_date || null, shop_id || null]
    );

    res.json({
      success: true,
      daily_summary: dailyRes.rows,
      entries: entriesRes.rows,
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 12. ดูการตั้งค่าเงื่อนไขวัน/เวลาโอนเงินร้านค้า และ % GP หลังบ้าน
router.get("/admin/finance/payout-schedules", async (req, res) => {
  const pool = getPool(req);
  try {
    const result = await pool.query(
      `SELECT
         sp.*,
         COALESCE(s.shop_name, 'ค่าเริ่มต้นทั้งระบบ (Default)') AS shop_name
       FROM shop_payout_schedules sp
       LEFT JOIN shops s ON s.shop_id::text = sp.shop_id::text
       WHERE sp.is_active = TRUE
       ORDER BY CASE WHEN sp.shop_id IS NULL THEN 0 ELSE 1 END ASC, sp.updated_at DESC`
    );
    res.json({ success: true, schedules: result.rows });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 13. บันทึก/แก้ไขเงื่อนไขวันและเวลาโอนเงินให้ร้านค้าหลังบ้าน
router.post("/admin/finance/payout-schedules", async (req, res) => {
  const {
    shop_id = null,
    payout_cycle = "DAILY", // 'INSTANT' | 'DAILY' | 'WEEKLY'
    payout_day_of_week = 5, // 0=อาทิตย์ .. 5=ศุกร์, 6=เสาร์
    payout_time_bkk = "18:00:00",
    gp_percent = 10,
    delivery_platform_fee_percent = 2,
  } = req.body || {};

  const pool = getPool(req);
  try {
    const cycle = ["INSTANT", "DAILY", "WEEKLY"].includes(String(payout_cycle).toUpperCase())
      ? String(payout_cycle).toUpperCase()
      : "DAILY";

    // ปิดกฎเก่าของร้านนั้น (หรือค่าเริ่มต้นระบบ) แล้วบันทึกกฎใหม่แบบ Append-only
    await pool.query(
      `UPDATE shop_payout_schedules
       SET is_active = FALSE, updated_at = NOW()
       WHERE is_active = TRUE
         AND (($1::text IS NULL AND shop_id IS NULL) OR shop_id::text = $1::text)`,
      [shop_id ? String(shop_id) : null]
    );

    const ins = await pool.query(
      `INSERT INTO shop_payout_schedules
        (shop_id, payout_cycle, payout_day_of_week, payout_time_bkk, gp_percent, delivery_platform_fee_percent, is_active)
       VALUES ($1::uuid, $2, $3, $4::time, $5, $6, TRUE)
       RETURNING *`,
      [
        shop_id ? String(shop_id) : null,
        cycle,
        cycle === "WEEKLY" ? Number(payout_day_of_week ?? 5) : null,
        String(payout_time_bkk || "18:00:00"),
        Number(gp_percent ?? 10),
        Number(delivery_platform_fee_percent ?? 2),
      ]
    );

    res.json({
      success: true,
      message: "บันทึกเงื่อนไขวันและเวลาโอนเงินร้านค้าเรียบร้อยแล้ว",
      schedule: ins.rows[0],
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ตัวทำงานอัตโนมัติทุก 30 วินาที:
// (A) ยืนยันรับสินค้าอัตโนมัติเมื่อครบ 5 นาทีแล้วลูกค้าไม่กดรับ + ลงบัญชีรายได้รายวัน
// (B) โอนเงินค่าสินค้าเข้ากระเป๋าร้านค้าอัตโนมัติเมื่อถึงเวลาที่ตั้งกฎไว้หลังบ้าน
function startDeliveryAutomationWorker(pgPool) {
  if (!pgPool || pgPool._deliveryWorkerStarted) return;
  pgPool._deliveryWorkerStarted = true;

  setInterval(async () => {
    const client = await pgPool.connect();
    try {
      // (A) Auto-accept งานที่ส่งถึงเกิน 5 นาที
      const dueJobs = await client.query(
        `SELECT job_id, ref_order_id FROM shipper_job_board
         WHERE status = 'DELIVERED_PENDING_CONFIRM'
           AND buyer_confirm_deadline_at IS NOT NULL
           AND buyer_confirm_deadline_at <= NOW()
         LIMIT 20`
      );
      for (const row of dueJobs.rows) {
        try {
          await client.query("BEGIN");
          await finalizeJobAndPayout(client, {
            jobId: row.job_id,
            confirmType: "AUTO_TIMEOUT_5M",
            rating: 5,
            reviewNote: "ระบบยืนยันรับสินค้าอัตโนมัติ (ครบ 5 นาที)",
          });

          if (row.ref_order_id && typeof recordOrderSettlementLedger === "function") {
            await recordOrderSettlementLedger(client, {
              orderId: row.ref_order_id,
              jobId: row.job_id,
            });
          }

          await client.query("COMMIT");
        } catch {
          await client.query("ROLLBACK");
        }
      }

      // (B) โอนเงินร้านค้าที่ครบกำหนดเวลาจ่ายตามกฎหลังบ้าน
      const duePayouts = await client.query(
        `SELECT * FROM merchant_settlement_queue
         WHERE status = 'PENDING_RELEASE' AND scheduled_release_at <= NOW()
         LIMIT 20`
      );
      for (const p of duePayouts.rows) {
        try {
          await client.query("BEGIN");
          const lockP = await client.query(
            `SELECT * FROM merchant_settlement_queue WHERE settlement_id = $1 AND status = 'PENDING_RELEASE' FOR UPDATE`,
            [p.settlement_id]
          );
          if (lockP.rowCount > 0) {
            const mw = await client.query(
              `SELECT wallet_id, balance FROM wallets
               WHERE account_id::text = $1::text AND (status IS NULL OR status = 'ACTIVE')
               ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
              [String(p.merchant_account_id)]
            );
            if (mw.rowCount > 0) {
              const w = mw.rows[0];
              const balBefore = Number(w.balance || 0);
              const amt = Number(p.net_payout_amount || 0);
              const balAfter = Number((balBefore + amt).toFixed(2));
              const txRef = `SHOP-SETTLE-${p.settlement_id}`;

              await client.query(
                `UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id::text = $2::text`,
                [balAfter, String(w.wallet_id)]
              );
                  await client.query(
                `INSERT INTO wallet_transactions (
                    wallet_id, account_id, tx_ref, tx_type, direction,
                    amount, balance_before, balance_after,
                    reference_type, reference_id, counterparty_name, description, status, created_by
                 ) VALUES ($1,$2,$3,'MERCHANT_ORDER_SETTLEMENT','IN',$4,$5,$6,'SHOP_ORDER',$7,'ระบบชำระเงินร้านค้า Banrao',$8,'COMPLETED',$9)`,
                [
                  String(w.wallet_id),
                  String(p.merchant_account_id),
                  txRef,
                  amt,
                  balBefore,
                  balAfter,
                  String(p.order_id),
                  `โอนเงินค่าสินค้าสุทธิเข้ากระเป๋าร้านค้า (Settlement #${p.settlement_id})`,
                  String(p.merchant_account_id),
                ]
              );
              await client.query(
                `UPDATE merchant_settlement_queue
                 SET status = 'RELEASED', released_at = NOW(), wallet_tx_ref = $2
                 WHERE settlement_id = $1`,
                [p.settlement_id, txRef]
              );

              // อัปเดตสถานะในตารางรายงานบัญชีรายวันให้ตรงกันว่าโอนเข้าร้านค้าแล้ว
              await client.query(
                `UPDATE order_settlement_ledger
                 SET payout_status = 'COMPLETED',
                     paid_out_at = NOW(),
                     note = COALESCE(note, '') || ' • โอนเข้ากระเป๋าร้านค้าแล้ว (' || $2 || ')'
                 WHERE order_id::text = $1::text
                   AND entry_type = 'SHOP_PAYOUT_SCHEDULED'
                   AND payout_status = 'PENDING_SCHEDULED'`,
                [String(p.order_id), txRef]
              );
            }
          }
          await client.query("COMMIT");
        } catch {
          await client.query("ROLLBACK");
        }
      }
    } catch (err) {
      console.error("[DeliveryAutomationWorker] error:", err.message);
    } finally {
      client.release();
    }
  }, 30000);
}

// ==================== ร้านค้ากด "ตั้งเป็นไรเดอร์ประจำร้าน" / "ยกเลิก" / "งดรับงาน" (Append-only Toggle) ====================
router.post("/merchant/preferred-rider", async (req, res) => {
  const {
    shop_id,
    shipper_account_id,
    shipper_id = null,
    relation_type = "PREFERRED", // 'PREFERRED' | 'BLOCKED' | 'NONE' (ยกเลิก)
    note = "",
  } = req.body || {};
  const pool = getPool(req);

  try {
    if (!shop_id || !shipper_account_id) {
      throw new Error("ข้อมูลร้านค้าหรือไรเดอร์ไม่ครบถ้วน");
    }

    // ปิดสถานะเดิมก่อนเสมอ (ไม่ลบประวัติทิ้ง)
    await pool.query(
      `UPDATE shop_preferred_riders
       SET status = 'INACTIVE', updated_at = NOW()
       WHERE shop_id::text = $1::text
         AND shipper_account_id::text = $2::text
         AND status = 'ACTIVE'`,
      [String(shop_id), String(shipper_account_id)]
    );

    if (relation_type === "PREFERRED" || relation_type === "BLOCKED") {
      await pool.query(
        `INSERT INTO shop_preferred_riders
          (shop_id, shipper_account_id, shipper_id, relation_type, status, note)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'ACTIVE', $5)`,
        [
          String(shop_id),
          String(shipper_account_id),
          shipper_id ? String(shipper_id) : null,
          relation_type,
          String(note || ""),
        ]
      );
    }

    res.json({
      success: true,
      message:
        relation_type === "PREFERRED"
          ? "บันทึกเป็นไรเดอร์ประจำร้านเรียบร้อยแล้ว ระบบจะส่งงานใหม่ให้ไรเดอร์ท่านนี้เห็นก่อนใคร!"
          : relation_type === "BLOCKED"
          ? "บันทึกงดรับงานจากไรเดอร์ท่านนี้เรียบร้อยแล้ว"
          : "ยกเลิกสถานะเรียบร้อยแล้ว",
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== ร้านค้าให้คะแนนดาวและประเมินไรเดอร์หลังส่งงานเสร็จ ====================
router.post("/merchant/rate-rider", async (req, res) => {
  const {
    shop_id,
    order_id,
    job_id,
    shipper_account_id,
    rating = 5,
    tags = [],
    comment = "",
  } = req.body || {};
  const pool = getPool(req);

  try {
    const safeRating = Math.min(5, Math.max(1, Number(rating || 5)));
    await pool.query(
      `INSERT INTO shop_rider_reviews
        (shop_id, order_id, job_id, shipper_account_id, rating, tags, comment)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::text[], $7)
       ON CONFLICT (job_id) DO UPDATE SET
         rating = EXCLUDED.rating,
         tags = EXCLUDED.tags,
         comment = EXCLUDED.comment`,
      [
        String(shop_id),
        String(order_id),
        String(job_id),
        String(shipper_account_id),
        safeRating,
        Array.isArray(tags) ? tags : [],
        String(comment || ""),
      ]
    );

    res.json({
      success: true,
      message: "บันทึกคะแนนประเมินไรเดอร์เรียบร้อยแล้ว",
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== หลังบ้านไรเดอร์: สรุปงานส่งสำเร็จวันนี้, อัตราตรงเวลา, ดาวลูกค้า/ร้านค้า และจำนวนร้านประจำ ====================
router.get("/shipper/performance-dashboard/:account_id", async (req, res) => {
  const { account_id } = req.params;
  const pool = getPool(req);

  try {
    const statsRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'COMPLETED' AND (completed_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date)::int AS completed_today,
         COALESCE(SUM(shipper_net_earning) FILTER (WHERE status = 'COMPLETED' AND (completed_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date), 0) AS earning_today,
         COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS total_completed_all,
         COALESCE(SUM(shipper_net_earning) FILTER (WHERE status = 'COMPLETED'), 0) AS total_earning_all,
         COUNT(*) FILTER (WHERE status = 'COMPLETED' AND COALESCE(delivery_time_diff_minutes, 0) >= 0)::int AS total_on_time,
         ROUND(AVG(rating) FILTER (WHERE status = 'COMPLETED' AND rating IS NOT NULL), 2) AS avg_customer_rating,
         COUNT(rating) FILTER (WHERE status = 'COMPLETED' AND rating IS NOT NULL)::int AS customer_rating_count
       FROM shipper_job_board
       WHERE assigned_account_id::text = $1::text`,
      [String(account_id)]
    );

    const preferredCountRes = await pool.query(
      `SELECT COUNT(DISTINCT shop_id)::int AS favorite_shop_count
       FROM shop_preferred_riders
       WHERE shipper_account_id::text = $1::text
         AND relation_type = 'PREFERRED'
         AND status = 'ACTIVE'`,
      [String(account_id)]
    );

    const recentReviewsRes = await pool.query(
      `SELECT
         j.job_no,
         j.pickup_name AS shop_name,
         j.rating AS customer_rating,
         j.review_comment AS customer_review,
         j.delivery_time_diff_minutes,
         j.shipper_net_earning,
         j.completed_at,
         srr.rating AS shop_rating,
         srr.comment AS shop_review
       FROM shipper_job_board j
       LEFT JOIN shop_rider_reviews srr ON srr.job_id = j.job_id
       WHERE j.assigned_account_id::text = $1::text
         AND j.status = 'COMPLETED'
       ORDER BY j.completed_at DESC
       LIMIT 30`,
      [String(account_id)]
    );

    res.json({
      success: true,
      stats: {
        ...statsRes.rows[0],
        favorite_shop_count: preferredCountRes.rows[0]?.favorite_shop_count || 0,
      },
      recent_jobs: recentReviewsRes.rows,
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== 1. หลังบ้านร้านค้า: แสดงทั้งรถที่เคยส่งให้ร้าน + รถที่ลงทะเบียนในพื้นที่ใกล้ร้าน ====================
router.get("/merchant/delivery-dashboard/:shop_id", async (req, res) => {
  const { shop_id } = req.params;
  const { date_bkk } = req.query || {};
  const pool = getPool(req);

  try {
    const shopRes = await pool.query(
      `SELECT shop_id, shop_name, lat, lng FROM shops WHERE shop_id::text = $1::text LIMIT 1`,
      [String(shop_id)]
    );
    if (shopRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบข้อมูลร้านค้า" });
    }
    const shop = shopRes.rows[0];
    const shopLat = Number(shop.lat);
    const shopLng = Number(shop.lng);

    const targetDateSql = date_bkk
      ? `$2::date`
      : `(NOW() AT TIME ZONE 'Asia/Bangkok')::date`;
    const params = date_bkk ? [String(shop_id), String(date_bkk)] : [String(shop_id)];

    // 1. สรุปยอดจัดส่งในวันที่เลือก
    const summaryRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE j.status = 'COMPLETED' AND (j.completed_at AT TIME ZONE 'Asia/Bangkok')::date = ${targetDateSql})::int AS completed_today,
         COUNT(*) FILTER (WHERE j.status IN ('ACCEPTED', 'MERCHANT_HANDED_OVER', 'PICKED_UP', 'DELIVERED_PENDING_CONFIRM'))::int AS in_progress_now,
         COUNT(*) FILTER (WHERE j.status = 'COMPLETED' AND COALESCE(j.delivery_time_diff_minutes, 0) >= 0 AND (j.completed_at AT TIME ZONE 'Asia/Bangkok')::date = ${targetDateSql})::int AS on_time_today,
         ROUND(AVG(j.rating) FILTER (WHERE j.status = 'COMPLETED' AND j.rating IS NOT NULL), 2) AS avg_customer_rating
       FROM shipper_job_board j
       JOIN shop_orders o ON j.ref_order_id = o.order_id
       WHERE o.shop_id::text = $1::text`,
      params
    );

    // สรุปยอดเงินรอโอน vs โอนแล้วของร้านวันนี้
    const financeRes = await pool.query(
      `SELECT
         COALESCE(SUM(net_amount) FILTER (WHERE payout_status = 'PENDING_SCHEDULED'), 0) AS pending_payout_amount,
         COALESCE(SUM(net_amount) FILTER (WHERE payout_status IN ('COMPLETED', 'PAID_INSTANT')), 0) AS paid_payout_amount,
         MIN(scheduled_payout_at) FILTER (WHERE payout_status = 'PENDING_SCHEDULED') AS next_payout_at
       FROM order_settlement_ledger
       WHERE shop_id::text = $1::text
         AND entry_type = 'SHOP_PAYOUT_SCHEDULED'
         AND revenue_date_bkk = ${targetDateSql}`,
      params
    );

    // 2. ดึงรายชื่อรถทั้งหมด: ทั้งที่เคยส่งให้ร้านนี้ + ไรเดอร์ที่ลงทะเบียนในระบบ (เพื่อให้กดเลือกเป็นรถพึงพอใจได้ทันที)
    const ridersRes = await pool.query(
      `WITH shop_stats AS (
         SELECT
           j.assigned_account_id::text AS account_id_txt,
           COUNT(*) FILTER (WHERE j.status = 'COMPLETED')::int AS total_shop_deliveries,
           COUNT(*) FILTER (WHERE j.status = 'COMPLETED' AND (j.completed_at AT TIME ZONE 'Asia/Bangkok')::date = ${targetDateSql})::int AS today_shop_deliveries,
           COUNT(*) FILTER (WHERE j.status = 'COMPLETED' AND COALESCE(j.delivery_time_diff_minutes, 0) >= 0)::int AS on_time_deliveries,
           ROUND(AVG(j.delivery_time_diff_minutes) FILTER (WHERE j.status = 'COMPLETED'), 1) AS avg_time_diff_min,
           ROUND(AVG(j.rating) FILTER (WHERE j.status = 'COMPLETED' AND j.rating IS NOT NULL), 2) AS customer_avg_rating,
           COUNT(j.rating) FILTER (WHERE j.status = 'COMPLETED' AND j.rating IS NOT NULL)::int AS customer_rating_count,
           MAX(j.completed_at) AS last_delivered_at
         FROM shipper_job_board j
         JOIN shop_orders o ON j.ref_order_id = o.order_id
         WHERE o.shop_id::text = $1::text
           AND j.assigned_account_id IS NOT NULL
         GROUP BY j.assigned_account_id::text
       ),
       global_stats AS (
         SELECT
           assigned_account_id::text AS account_id_txt,
           ROUND(AVG(rating) FILTER (WHERE status = 'COMPLETED' AND rating IS NOT NULL), 2) AS global_rating,
           COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS global_completed
         FROM shipper_job_board
         WHERE assigned_account_id IS NOT NULL
         GROUP BY assigned_account_id::text
       )
       SELECT
         sp.account_id AS shipper_account_id,
         sp.shipper_id,
         COALESCE(sp.full_name, 'ไรเดอร์บ้านเรา') AS shipper_name,
         COALESCE(sp.phone, '') AS shipper_phone,
         COALESCE(sp.shipper_code, '') AS shipper_code,
         COALESCE(to_jsonb(sp)->>'license_plate', to_jsonb(sp)->>'vehicle_plate', '-') AS license_plate,
         COALESCE(to_jsonb(sp)->>'vehicle_type', 'รถจักรยานยนต์') AS vehicle_type,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'avatar_url', ''),
           NULLIF(to_jsonb(sp)->>'face_photo_url', ''),
           NULLIF(to_jsonb(up)->>'profile_image', ''),
           NULLIF(to_jsonb(up)->>'avatar_url', ''),
           ''
         ) AS shipper_avatar,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'current_lat', '')::double precision,
           NULLIF(to_jsonb(sp)->>'lat', '')::double precision,
           NULLIF(to_jsonb(sp)->>'registered_lat', '')::double precision,
           NULLIF(to_jsonb(sp)->>'base_lat', '')::double precision
         ) AS rider_lat,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'current_lng', '')::double precision,
           NULLIF(to_jsonb(sp)->>'lng', '')::double precision,
           NULLIF(to_jsonb(sp)->>'registered_lng', '')::double precision,
           NULLIF(to_jsonb(sp)->>'base_lng', '')::double precision
         ) AS rider_lng,
         COALESCE(ss.total_shop_deliveries, 0) AS total_shop_deliveries,
         COALESCE(ss.today_shop_deliveries, 0) AS today_shop_deliveries,
         COALESCE(ss.on_time_deliveries, 0) AS on_time_deliveries,
         ss.avg_time_diff_min,
         COALESCE(ss.customer_avg_rating, gs.global_rating, 5.00) AS customer_avg_rating,
         COALESCE(ss.customer_rating_count, 0) AS customer_rating_count,
         ss.last_delivered_at,
         (
           SELECT ROUND(AVG(srr.rating), 2)
           FROM shop_rider_reviews srr
           WHERE srr.shop_id::text = $1::text AND srr.shipper_account_id::text = sp.account_id::text
         ) AS shop_avg_rating,
         COALESCE(spr.relation_type, 'NONE') AS shop_relation_status
       FROM shipper_profiles sp
       LEFT JOIN user_accounts ua ON ua.account_id = sp.account_id
       LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
       LEFT JOIN shop_stats ss ON ss.account_id_txt = sp.account_id::text
       LEFT JOIN global_stats gs ON gs.account_id_txt = sp.account_id::text
       LEFT JOIN shop_preferred_riders spr
         ON spr.shop_id::text = $1::text
        AND spr.shipper_account_id::text = sp.account_id::text
        AND spr.status = 'ACTIVE'
       WHERE sp.account_id IS NOT NULL
         AND UPPER(COALESCE(to_jsonb(sp)->>'status', 'ACTIVE')) NOT IN ('REJECTED', 'SUSPENDED', 'BANNED')`,
      params
    );

    // กรองเฉพาะรถที่เคยส่งให้ร้าน, รถที่ร้านตั้งพึงพอใจ, หรือรถที่อยู่ในรัศมี 25 กม. จากร้าน
    const filteredRiders = ridersRes.rows
      .map((r) => {
        let distanceKm = null;
        if (
          Number.isFinite(shopLat) &&
          Number.isFinite(shopLng) &&
          r.rider_lat != null &&
          r.rider_lng != null &&
          Number.isFinite(Number(r.rider_lat)) &&
          Number.isFinite(Number(r.rider_lng))
        ) {
          const R = 6371;
          const dLat = ((Number(r.rider_lat) - shopLat) * Math.PI) / 180;
          const dLng = ((Number(r.rider_lng) - shopLng) * Math.PI) / 180;
          const a =
            Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos((shopLat * Math.PI) / 180) *
              Math.cos((Number(r.rider_lat) * Math.PI) / 180) *
              Math.sin(dLng / 2) *
              Math.sin(dLng / 2);
          const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          distanceKm = Number((R * c).toFixed(2));
        }
        return { ...r, distance_km: distanceKm };
      })
      .filter((r) => {
        if (r.shop_relation_status === "PREFERRED" || r.shop_relation_status === "BLOCKED") return true;
        if (r.total_shop_deliveries > 0) return true;
        if (r.distance_km === null) return true;
        return r.distance_km <= 25;
      })
      .sort((a, b) => {
        if (a.shop_relation_status === "PREFERRED" && b.shop_relation_status !== "PREFERRED") return -1;
        if (a.shop_relation_status !== "PREFERRED" && b.shop_relation_status === "PREFERRED") return 1;
        if (b.total_shop_deliveries !== a.total_shop_deliveries) {
          return b.total_shop_deliveries - a.total_shop_deliveries;
        }
        return (a.distance_km ?? 999) - (b.distance_km ?? 999);
      });

    // 3. รายการออเดอร์ที่ส่งสำเร็จในวันที่เลือก
    const recentJobsRes = await pool.query(
      `SELECT
         j.job_id,
         j.job_no,
         j.assigned_account_id AS shipper_account_id,
         o.order_id,
         o.order_no,
         o.subtotal_amount,
         j.status,
         j.delivery_time_diff_minutes,
         j.rating AS customer_rating,
         j.review_comment AS customer_review,
         j.shipper_dropoff_photo,
         j.completed_at,
         COALESCE(sp.full_name, 'ไรเดอร์บ้านเรา') AS shipper_name,
         COALESCE(to_jsonb(sp)->>'license_plate', to_jsonb(sp)->>'vehicle_plate', '-') AS license_plate,
         srr.rating AS shop_rating,
         srr.comment AS shop_review
       FROM shipper_job_board j
       JOIN shop_orders o ON j.ref_order_id = o.order_id
       LEFT JOIN shipper_profiles sp ON j.assigned_shipper_id = sp.shipper_id
       LEFT JOIN shop_rider_reviews srr ON srr.job_id = j.job_id AND srr.shop_id::text = $1::text
       WHERE o.shop_id::text = $1::text
         AND j.status = 'COMPLETED'
         AND (j.completed_at AT TIME ZONE 'Asia/Bangkok')::date = ${targetDateSql}
       ORDER BY j.completed_at DESC
       LIMIT 50`,
      params
    );

    res.json({
      success: true,
      summary: {
        ...summaryRes.rows[0],
        ...financeRes.rows[0],
      },
      riders: filteredRiders,
      completed_orders: recentJobsRes.rows,
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== รับพิกัด GPS สดจากคนขับตอนเปิดหน้ารอรับงาน ====================
router.post("/shipper/location/heartbeat", async (req, res) => {
  const { account_id, lat, lng } = req.body || {};
  const nLat = Number(lat);
  const nLng = Number(lng);

  if (!account_id || !Number.isFinite(nLat) || !Number.isFinite(nLng)) {
    return res.status(400).json({ success: false, message: "ข้อมูลพิกัดไม่ครบถ้วน" });
  }

  const pool = getPool(req);
  try {
    // สร้างคอลัมน์เก็บพิกัดอัตโนมัติหากยังไม่มีในตาราง
    await pool.query(`
      ALTER TABLE shipper_profiles
      ADD COLUMN IF NOT EXISTS current_lat DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS current_lng DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS is_online BOOLEAN DEFAULT true,
      ADD COLUMN IF NOT EXISTS last_gps_at TIMESTAMPTZ
    `);

    await pool.query(
      `UPDATE shipper_profiles
       SET current_lat = $2,
           current_lng = $3,
           is_online = true,
           last_gps_at = NOW()
       WHERE account_id::text = $1::text`,
      [String(account_id), nLat, nLng]
    );

    res.json({ success: true });
  } catch (err) {
    console.error("heartbeat error:", err);
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== 2. เช็กสถานะรถสดตอนร้านกด "แพ็คสำเร็จ -> เรียกรถ" (ดึงทั้งรถพึงพอใจและรถในพื้นที่) ====================
router.get("/merchant/riders-availability/:shop_id", async (req, res) => {
  const { shop_id } = req.params;
  const pool = getPool(req);

  try {
    const shopRes = await pool.query(
      `SELECT shop_id, shop_name, lat, lng FROM shops WHERE shop_id::text = $1::text LIMIT 1`,
      [String(shop_id)]
    );
    if (shopRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบข้อมูลร้านค้า" });
    }
    const shop = shopRes.rows[0];
    const shopLat = Number(shop.lat);
    const shopLng = Number(shop.lng);

    // 1. ดึงรายชื่อไรเดอร์ทั้งหมดแบบปลอดภัย (ใช้ to_jsonb ป้องกัน Error กรณีชื่อคอลัมน์ต่างกัน)
    const ridersRes = await pool.query(
      `SELECT
         sp.account_id,
         to_jsonb(sp)->>'shipper_id' AS shipper_id,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'full_name', ''),
           NULLIF(TRIM(CONCAT(COALESCE(to_jsonb(up)->>'first_name', ''), ' ', COALESCE(to_jsonb(up)->>'last_name', ''))), ''),
           'ไรเดอร์บ้านเรา'
         ) AS shipper_name,
         COALESCE(NULLIF(to_jsonb(sp)->>'phone', ''), NULLIF(to_jsonb(ua)->>'username_phone', ''), '') AS shipper_phone,
         COALESCE(to_jsonb(sp)->>'shipper_code', '') AS shipper_code,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'license_plate', ''),
           NULLIF(to_jsonb(sp)->>'vehicle_plate', ''),
           '-'
         ) AS license_plate,
         COALESCE(NULLIF(to_jsonb(sp)->>'vehicle_type', ''), 'รถจักรยานยนต์') AS vehicle_type,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'avatar_url', ''),
           NULLIF(to_jsonb(sp)->>'face_photo_url', ''),
           NULLIF(to_jsonb(up)->>'profile_image', ''),
           NULLIF(to_jsonb(up)->>'profile_image_url', ''),
           NULLIF(to_jsonb(up)->>'avatar_url', ''),
           ''
         ) AS shipper_avatar,
         COALESCE(NULLIF(to_jsonb(sp)->>'approval_status', ''), NULLIF(to_jsonb(sp)->>'status', ''), 'ACTIVE') AS profile_status,
         to_jsonb(sp)->>'is_online' AS is_online_raw,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'current_lat', '')::double precision,
           NULLIF(to_jsonb(sp)->>'lat', '')::double precision,
           NULLIF(to_jsonb(sp)->>'registered_lat', '')::double precision,
           NULLIF(to_jsonb(sp)->>'base_lat', '')::double precision,
           NULLIF(to_jsonb(up)->>'lat', '')::double precision,
           NULLIF(to_jsonb(up)->>'address_lat', '')::double precision
         ) AS rider_lat,
         COALESCE(
           NULLIF(to_jsonb(sp)->>'current_lng', '')::double precision,
           NULLIF(to_jsonb(sp)->>'lng', '')::double precision,
           NULLIF(to_jsonb(sp)->>'registered_lng', '')::double precision,
           NULLIF(to_jsonb(sp)->>'base_lng', '')::double precision,
           NULLIF(to_jsonb(up)->>'lng', '')::double precision,
           NULLIF(to_jsonb(up)->>'address_lng', '')::double precision
         ) AS rider_lng
       FROM shipper_profiles sp
       LEFT JOIN user_accounts ua ON ua.account_id::text = sp.account_id::text
       LEFT JOIN user_profiles up ON up.profile_id::text = ua.profile_id::text
       WHERE sp.account_id IS NOT NULL`
    );

    // 2. ดึงประวัติการส่งให้ร้านนี้ (แยก try/catch กันพัง)
    const historyMap = new Map();
    try {
      const histRes = await pool.query(
        `SELECT
           j.assigned_account_id::text AS account_id_txt,
           COUNT(*) FILTER (WHERE j.status = 'COMPLETED')::int AS shop_completed_count,
           COUNT(*) FILTER (
             WHERE j.status = 'COMPLETED'
               AND COALESCE(NULLIF(to_jsonb(j)->>'delivery_time_diff_minutes', '')::numeric, 0) >= 0
           )::int AS shop_on_time_count,
           ROUND(
             AVG(NULLIF(to_jsonb(j)->>'rating', '')::numeric)
               FILTER (WHERE j.status = 'COMPLETED' AND NULLIF(to_jsonb(j)->>'rating', '') IS NOT NULL),
             2
           ) AS customer_avg_rating
         FROM shipper_job_board j
         JOIN shop_orders o ON j.ref_order_id::text = o.order_id::text
         WHERE o.shop_id::text = $1::text
           AND j.assigned_account_id IS NOT NULL
         GROUP BY j.assigned_account_id::text`,
        [String(shop_id)]
      );
      histRes.rows.forEach((h) => historyMap.set(h.account_id_txt, h));
    } catch {
      // ignore if optional columns not ready
    }

    // 3. ดึงรายชื่อรถที่ร้านตั้งเป็นพึงพอใจ / บล็อก (แยก try/catch กันพัง)
    const prefMap = new Map();
    try {
      const prefRes = await pool.query(
        `SELECT shipper_account_id::text AS account_id_txt, relation_type, note
         FROM shop_preferred_riders
         WHERE shop_id::text = $1::text AND status = 'ACTIVE'`,
        [String(shop_id)]
      );
      prefRes.rows.forEach((p) => prefMap.set(p.account_id_txt, p));
    } catch {
      // ignore if table not ready
    }

    // 4. เช็กว่าไรเดอร์คนไหนกำลังติดงานส่งของอยู่
    const busyMap = new Map();
    try {
      const busyRes = await pool.query(
        `SELECT assigned_account_id::text AS account_id_txt, job_no
         FROM shipper_job_board
         WHERE assigned_account_id IS NOT NULL
           AND status IN ('ACCEPTED', 'MERCHANT_HANDED_OVER', 'PICKED_UP', 'DELIVERED_PENDING_CONFIRM')`
      );
      busyRes.rows.forEach((b) => busyMap.set(b.account_id_txt, b.job_no));
    } catch {
      // ignore
    }

    const formatted = ridersRes.rows
      .map((r) => {
        const accKey = String(r.account_id);
        const pref = prefMap.get(accKey);
        const hist = historyMap.get(accKey);
        const busyJobNo = busyMap.get(accKey) || null;

        const relationType = pref?.relation_type || "NONE";
        const shopCompletedCount = Number(hist?.shop_completed_count || 0);
        const shopOnTimeCount = Number(hist?.shop_on_time_count || 0);
        const customerAvgRating = hist?.customer_avg_rating || null;

        let distanceKm = null;
        if (
          Number.isFinite(shopLat) &&
          Number.isFinite(shopLng) &&
          r.rider_lat != null &&
          r.rider_lng != null &&
          Number.isFinite(Number(r.rider_lat)) &&
          Number.isFinite(Number(r.rider_lng))
        ) {
          const R = 6371;
          const dLat = ((Number(r.rider_lat) - shopLat) * Math.PI) / 180;
          const dLng = ((Number(r.rider_lng) - shopLng) * Math.PI) / 180;
          const a =
            Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos((shopLat * Math.PI) / 180) *
              Math.cos((Number(r.rider_lat) * Math.PI) / 180) *
              Math.sin(dLng / 2) *
              Math.sin(dLng / 2);
          const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          distanceKm = Number((R * c).toFixed(2));
        }

        const profStatus = String(r.profile_status || "ACTIVE").toUpperCase();

        let availabilityStatus = "AVAILABLE";
        let availabilityLabel = "ว่าง • พร้อมรับงาน";
        let canCallDirect = true;

        if (["SUSPENDED", "INACTIVE", "EXPIRED", "REJECTED", "CLOSED"].includes(profStatus)) {
          availabilityStatus = "CLOSED";
          availabilityLabel = "ปิดการรับงาน / พักสิทธิ์";
          canCallDirect = false;
        } else if (busyJobNo) {
          availabilityStatus = "BUSY";
          availabilityLabel = `ติดงานจัดส่งอยู่ (#${busyJobNo})`;
          canCallDirect = false;
        }

        const onTimePercent =
          shopCompletedCount > 0
            ? Math.round((shopOnTimeCount / shopCompletedCount) * 100)
            : 100;

        return {
          ...r,
          relation_type: relationType,
          preference_note: pref?.note || null,
          shop_completed_count: shopCompletedCount,
          shop_on_time_count: shopOnTimeCount,
          customer_avg_rating: customerAvgRating,
          active_busy_job_no: busyJobNo,
          distance_km: distanceKm,
          availability_status: availabilityStatus,
          availability_label: availabilityLabel,
          can_call_direct: canCallDirect,
          on_time_percent: onTimePercent,
        };
      })
      .filter((r) => {
        if (r.relation_type === "BLOCKED") return false;
        if (r.relation_type === "PREFERRED" || r.shop_completed_count > 0) return true;
        if (r.distance_km === null) return true;
        return r.distance_km <= 30;
      });

    formatted.sort((a, b) => {
      if (a.relation_type === "PREFERRED" && b.relation_type !== "PREFERRED") return -1;
      if (a.relation_type !== "PREFERRED" && b.relation_type === "PREFERRED") return 1;
      if (a.can_call_direct && !b.can_call_direct) return -1;
      if (!a.can_call_direct && b.can_call_direct) return 1;
      if (a.distance_km != null && b.distance_km != null) return a.distance_km - b.distance_km;
      return b.shop_completed_count - a.shop_completed_count;
    });

    res.json({
      success: true,
      shop,
      riders: formatted,
    });
  } catch (err) {
    console.error("riders-availability error:", err);
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== 2. ร้านค้ากด "แพ็คสำเร็จ -> เรียกรถ" (เลือกโพสต์ลง Board ทั่วไป หรือ เรียกตรงรถที่พึงพอใจ) ====================
router.post("/merchant/orders/:order_id/dispatch", async (req, res) => {
  const { order_id } = req.params;
  const {
    shop_id,
    dispatch_mode = "BOARD", // 'BOARD' | 'PREFERRED_RIDER'
    target_shipper_account_id = null,
    packed_photo_url = null,
    after_pack_url = null,
  } = req.body || {};

  const pool = getPool(req);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const ordRes = await client.query(
      `SELECT o.*, s.shop_name, s.address AS shop_address, s.lat AS shop_lat, s.lng AS shop_lng
       FROM shop_orders o
       JOIN shops s ON o.shop_id = s.shop_id
       WHERE o.order_id::text = $1::text
       FOR UPDATE`,
      [String(order_id)]
    );
    if (ordRes.rowCount === 0) throw new Error("ไม่พบคำสั่งซื้อ");
    const order = ordRes.rows[0];

    let targetRiderName = "";
    if (dispatch_mode === "PREFERRED_RIDER") {
      if (!target_shipper_account_id) {
        throw new Error("กรุณาเลือกรถ/ไรเดอร์ที่ต้องการเรียกใช้บริการ");
      }

      const busyCheck = await client.query(
        `SELECT job_no FROM shipper_job_board
         WHERE assigned_account_id::text = $1::text
           AND status IN ('ACCEPTED', 'MERCHANT_HANDED_OVER', 'PICKED_UP', 'DELIVERED_PENDING_CONFIRM')
         LIMIT 1`,
        [String(target_shipper_account_id)]
      );
      if (busyCheck.rowCount > 0) {
        throw new Error("ไรเดอร์ท่านนี้เพิ่งติดงานจัดส่งอื่น กรุณาเลือกคันอื่นหรือโพสต์ลงกระดานทั่วไป");
      }

      const profCheck = await client.query(
        `SELECT full_name,
                COALESCE(to_jsonb(sp)->>'status', 'ACTIVE') AS status,
                COALESCE(to_jsonb(sp)->>'is_online', 'true') AS is_online
         FROM shipper_profiles sp
         WHERE account_id::text = $1::text
         LIMIT 1`,
        [String(target_shipper_account_id)]
      );
      const prof = profCheck.rows[0];
      if (!prof) throw new Error("ไม่พบข้อมูลโปรไฟล์ไรเดอร์");
      if (
        ["SUSPENDED", "INACTIVE", "EXPIRED", "REJECTED", "CLOSED"].includes(
          String(prof.status).toUpperCase()
        )
      ) {
        throw new Error("ไรเดอร์ท่านนี้ปิดการรับงานหรือถูกพักสิทธิ์อยู่ กรุณาเลือกคันอื่น");
      }
      targetRiderName = prof.full_name || "ไรเดอร์ประจำร้าน";
    }

    const incomingPhoto = packed_photo_url || after_pack_url || null;
    let r2PhotoUrl = incomingPhoto;
    if (
      incomingPhoto &&
      typeof incomingPhoto === "string" &&
      incomingPhoto.startsWith("data:image/") &&
      typeof uploadBufferToR2 === "function"
    ) {
      const matches = incomingPhoto.match(/^data:(image\/\w+);base64,(.+)$/);
      if (matches) {
        const mime = matches[1];
        const ext = mime.split("/")[1] || "jpg";
        const buf = Buffer.from(matches[2], "base64");
        r2PhotoUrl = await uploadBufferToR2(
          buf,
          `shops/orders/packed-${order.order_id}-${Date.now()}.${ext}`,
          mime
        );
      }
    }

    await client.query(
      `UPDATE shop_orders
       SET status = 'READY_FOR_PICKUP',
           updated_at = NOW()
       WHERE order_id::text = $1::text`,
      [String(order_id)]
    );

    const normalizedMode = dispatch_mode === "PREFERRED_RIDER" ? "PREFERRED_RIDER" : "BOARD";
    const targetAccountParam =
      normalizedMode === "PREFERRED_RIDER" && target_shipper_account_id
        ? String(target_shipper_account_id)
        : null;

    const existingJob = await client.query(
      `SELECT * FROM shipper_job_board WHERE ref_order_id::text = $1::text ORDER BY created_at DESC LIMIT 1`,
      [String(order_id)]
    );

    let jobRow = null;
    if (existingJob.rowCount > 0) {
      const upd = await client.query(
        `UPDATE shipper_job_board
         SET status = 'OPEN',
             dispatch_mode = $2::text,
             target_shipper_account_id = NULLIF($3::text, '')::uuid,
             target_expires_at = CASE WHEN $2::text = 'PREFERRED_RIDER' THEN NOW() + INTERVAL '2 minutes' ELSE NULL END,
             updated_at = NOW()
         WHERE job_id::text = $1::text
         RETURNING *`,
        [String(existingJob.rows[0].job_id), normalizedMode, targetAccountParam]
      );
      jobRow = upd.rows[0];
    } else {
      const jobNo = `JOB-${order.order_no || Date.now()}`;
      const verifyCode = String(Math.floor(100000 + Math.random() * 900000));
      const collateral = Number(order.subtotal_amount || 0);
      const netEarning = Number(order.delivery_fee || 0);
      const ins = await client.query(
        `INSERT INTO shipper_job_board (
           job_no, ref_order_id, job_category, status,
           pickup_name, pickup_address, pickup_lat, pickup_lng,
           dropoff_name, dropoff_address, dropoff_lat, dropoff_lng,
           item_collateral_amount, shipper_net_earning, pickup_verify_code,
           dispatch_mode, target_shipper_account_id, target_expires_at,
           customer_account_id
         ) VALUES (
           $1, $2::uuid, 'FOOD_DELIVERY', 'OPEN',
           $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13,
           $14::text, NULLIF($15::text, '')::uuid,
           CASE WHEN $14::text = 'PREFERRED_RIDER' THEN NOW() + INTERVAL '2 minutes' ELSE NULL END,
           $16::uuid
         )
         RETURNING *`,
        [
          jobNo,
          String(order.order_id),
          order.shop_name || "ร้านค้าบ้านเรา",
          order.shop_address || "",
          order.shop_lat || null,
          order.shop_lng || null,
          order.buyer_name || "ลูกค้าบ้านเรา",
          order.delivery_address || "",
          order.delivery_lat || null,
          order.delivery_lng || null,
          collateral,
          netEarning,
          verifyCode,
          normalizedMode,
          targetAccountParam,
          String(order.buyer_account_id),
        ]
      );
      jobRow = ins.rows[0];
    }

    await client.query("COMMIT");
    res.json({
      success: true,
      job: jobRow,
      packed_photo_url: r2PhotoUrl,
      message:
        normalizedMode === "PREFERRED_RIDER"
          ? `ส่งคำขอเรียกรถตรงไปยัง "${targetRiderName}" เรียบร้อยแล้ว! (สงวนสิทธิ์รับงาน 2 นาที)`
          : "ส่งออเดอร์ขึ้นกระดานรับงานทั่วไปเรียบร้อยแล้ว!",
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

router.startDeliveryAutomationWorker = startDeliveryAutomationWorker;
module.exports = router;