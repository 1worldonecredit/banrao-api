const express = require("express");
const router = express.Router();
const crypto = require("crypto");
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

// ===== ยูทิลิตี้พื้นฐาน =====
const VEHICLE_CATEGORY_MAP = {
  MOTORCYCLE: "FOOD_DELIVERY",
  SEDAN: "PASSENGER",
  SUV: "PASSENGER",
  VAN_VIP: "PASSENGER",
  VAN_10: "PASSENGER",
  PICKUP: "FREIGHT_MOVING",
  PICKUP_BOX: "FREIGHT_MOVING",
  TRUCK_6W: "FREIGHT_MOVING",
  TRUCK_10W: "FREIGHT_MOVING",
  TRAILER: "FREIGHT_MOVING",
};

function getThaiTodayYMD() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
}

function getThaiYearBE() {
  return Number(getThaiTodayYMD().slice(0, 4)) + 543;
}

function daysUntil(dateVal) {
  if (!dateVal) return -999;
  const today = new Date(`${getThaiTodayYMD()}T00:00:00+07:00`);
  const target = new Date(dateVal);
  return Math.floor((target.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
}

function hashDriverPin(pin) {
  return crypto.createHash("sha256").update(`banrao_driver_pin:${String(pin)}`).digest("hex");
}

// ตรวจสิทธิ์การรับงาน (Hard-Lock เอกสารหมดอายุ / ไม่จ่ายค่าสมัคร / แบน)
function evaluateShipperCompliance(shipper, settings) {
  const alertDays = Number(settings?.expiry_alert_days || 30);
  const blockers = [];
  const warnings = [];

  if (shipper.approval_status === "BANNED") {
    blockers.push(`บัญชีถูกตัดสิทธิ์รับงานถาวร: ${shipper.ban_reason || "ถูกร้องเรียนครบกำหนด"}`);
  } else if (
    shipper.approval_status === "SUSPENDED" ||
    (shipper.suspended_until && new Date(shipper.suspended_until) > new Date())
  ) {
    blockers.push(
      `บัญชีถูกระงับชั่วคราวถึงวันที่ ${new Date(shipper.suspended_until).toLocaleDateString("th-TH", {
        timeZone: "Asia/Bangkok",
      })}`
    );
  } else if (shipper.approval_status !== "ACTIVE") {
    blockers.push("บัญชียังไม่เปิดใช้งาน (รอตรวจสอบเอกสาร หรือยังไม่ชำระค่าสมัคร)");
  }

  if (!shipper.registration_fee_paid) {
    blockers.push("ยังไม่ได้ชำระค่าสมัครแรกเข้า");
  }

  const checks = [
    { key: "license", label: "ใบขับขี่", date: shipper.license_expiry_date },
    { key: "tax", label: "ภาษีรถยนต์/ป้ายภาษี", date: shipper.tax_expiry_date },
    { key: "prb", label: "พ.ร.บ.", date: shipper.prb_expiry_date },
    { key: "system", label: "อายุการใช้งานระบบรายปี", date: shipper.system_expiry_date },
  ];

  for (const c of checks) {
    if (!c.date) continue;
    const left = daysUntil(c.date);
    if (left < 0) {
      blockers.push(`${c.label}หมดอายุแล้ว กรุณาต่ออายุและอัปโหลดเอกสารใหม่`);
    } else if (left <= alertDays) {
      warnings.push(`${c.label}จะหมดอายุในอีก ${left} วัน`);
    }
  }

  return {
    can_accept_jobs: blockers.length === 0,
    blockers,
    warnings,
  };
}

// ตรวจรหัส PIN Admin (ใช้ตาราง sys_approval_pins เดิม)
async function verifyAdminPin(client, adminAccountId, inputPin) {
  const cleanPin = String(inputPin || "").trim();
  if (!cleanPin) return false;
  const res = await client.query(
    `SELECT pin_code FROM sys_approval_pins
     WHERE is_active = true
       AND (pin_purpose IN ('ADMIN_PAYOUT', 'SUPER_ADMIN', 'FINANCE_APPROVAL')
            OR ($1::text <> '' AND account_id::text = $1::text))
     ORDER BY updated_at DESC LIMIT 5`,
    [String(adminAccountId || "")]
  );
  return res.rows.some(
    (r) => r.pin_code && r.pin_code !== "HASHED" && String(r.pin_code).trim() === cleanPin
  );
}

// ============================================================================
// 0. แปลงรหัสผู้แนะนำ ?ref= (รองรับทั้งเบอร์โทร และ account_id)
// ============================================================================
router.get("/referrers/resolve", async (req, res) => {
  try {
    const pool = getPool(req);
    const ref = String(req.query.ref || "").trim();
    if (!ref) {
      return res.status(400).json({ success: false, message: "ไม่พบรหัสผู้แนะนำ" });
    }

    const digits = ref.replace(/\D/g, "");
    const q = await pool.query(
      `SELECT
          ua.account_id,
          ua.username_phone AS phone,
          up.first_name,
          up.last_name,
          up.nickname,
          up.province_name AS province,
          (
            SELECT cpm.image_url FROM citizen_profiles_media cpm
            WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
            ORDER BY cpm.uploaded_at DESC LIMIT 1
          ) AS profile_image
       FROM user_accounts ua
       LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
       WHERE ($1::text <> '' AND REPLACE(COALESCE(ua.username_phone, ''), '-', '') = $1::text)
          OR ua.account_id::text = $2::text
       LIMIT 1`,
      [digits, ref]
    );

    if (q.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบข้อมูลผู้แนะนำ" });
    }

    const u = q.rows[0];
    res.json({
      success: true,
      referrer_phone: String(u.phone || "").replace(/\D/g, "").slice(0, 10),
      data: u,
    });
  } catch (err) {
    console.error("GET /referrers/resolve error:", err);
    res.status(500).json({ success: false, message: "ค้นหาผู้แนะนำไม่สำเร็จ" });
  }
});

// ============================================================================
// 1. ดึงข้อมูลบุคคลจากเลขบัตรประชาชน + โหลดสคริปต์เสียง AI Cyrus
// ============================================================================
router.get("/shipper/lookup-citizen", async (req, res) => {
  try {
    const pool = getPool(req);
    const { citizen_id, account_id } = req.query;
    if (!citizen_id && !account_id) {
      return res.status(400).json({ success: false, message: "กรุณาระบุเลขบัตรประชาชน" });
    }

    const q = await pool.query(
      `SELECT
          ua.account_id,
          ua.username_phone AS phone,
          up.citizen_id,
          TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS full_name,
          (
            SELECT cpm.image_url FROM citizen_profiles_media cpm
            WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
            ORDER BY cpm.uploaded_at DESC LIMIT 1
          ) AS avatar_url
       FROM user_accounts ua
       LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
       WHERE ($1::text <> '' AND up.citizen_id = $1::text)
          OR ($2::text <> '' AND ua.account_id::text = $2::text)
       LIMIT 1`,
      [String(citizen_id || "").trim(), String(account_id || "").trim()]
    );

    if (q.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบข้อมูลบัตรประชาชนนี้ในระบบบ้านเรา" });
    }
    res.json({ success: true, citizen: q.rows[0] });
  } catch (err) {
    console.error("GET /shipper/lookup-citizen error:", err);
    res.status(500).json({ success: false, message: "ค้นหาข้อมูลบุคคลไม่สำเร็จ" });
  }
});

// ============================================================================
// 2. ลงทะเบียน / ส่งคำขอแก้ไข บ้านเรา Shipper + ดูสถานะของตนเอง
// ============================================================================
router.get("/shipper/my-profile", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id } = req.query;
    if (!account_id) return res.status(400).json({ success: false, message: "ต้องระบุ account_id" });

    const [pRes, sRes] = await Promise.all([
      pool.query(`SELECT * FROM shipper_profiles WHERE account_id = $1 LIMIT 1`, [account_id]),
      pool.query(`SELECT * FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`),
    ]);
    const settings = sRes.rows[0] || {
      registration_fee: 3500,
      annual_renewal_fee: 500,
      expiry_alert_days: 30,
    };

    if (pRes.rowCount === 0) {
      return res.json({ success: true, shipper: null, settings });
    }
    const shipper = pRes.rows[0];
    const compliance = evaluateShipperCompliance(shipper, settings);
    res.json({ success: true, shipper, compliance, settings });
  } catch (err) {
    console.error("GET /shipper/my-profile error:", err);
    res.status(500).json({ success: false, message: "โหลดข้อมูล Shipper ไม่สำเร็จ" });
  }
});

router.post("/shipper/register", async (req, res) => {
  const b = req.body || {};
  const required = [
    "account_id",
    "citizen_id",
    "full_name",
    "license_type",
    "license_expiry_date",
    "license_image_url",
    "vehicle_type",
    "vehicle_brand",
    "vehicle_reg_year",
    "vehicle_reg_type",
    "license_plate",
    "vehicle_img_front",
    "vehicle_img_left",
    "vehicle_img_right",
    "vehicle_img_back",
    "tax_expiry_date",
    "tax_image_url",
    "prb_expiry_date",
    "prb_image_url",
  ];
  for (const field of required) {
    if (!b[field]) {
      return res.status(400).json({ success: false, message: `กรุณากรอกข้อมูลให้ครบถ้วน (${field})` });
    }
  }

  try {
    const pool = getPool(req);
    const serviceCategory = VEHICLE_CATEGORY_MAP[b.vehicle_type] || "FOOD_DELIVERY";
    const existRes = await pool.query(
      `SELECT shipper_id, approval_status FROM shipper_profiles WHERE account_id = $1 LIMIT 1`,
      [b.account_id]
    );

    if (existRes.rowCount > 0) {
      const curStatus = existRes.rows[0].approval_status;
      const nextStatus = curStatus === "ACTIVE" ? "ACTIVE" : "PENDING_REVIEW";
      const nextAppType = curStatus === "NEEDS_REVISION" ? "RESUBMITTED" : "NEW";

      const upd = await pool.query(
        `UPDATE shipper_profiles SET
            citizen_id = $1, full_name = $2, phone = $3, avatar_url = COALESCE($4, avatar_url),
            license_type = $5, license_no = $6, license_expiry_date = $7::date, license_image_url = $8,
            vehicle_type = $9, service_category = $10, vehicle_brand = $11, vehicle_model = $12,
            vehicle_reg_year = $13, vehicle_reg_type = $14, license_plate = $15, license_plate_province = $16,
            vehicle_img_front = $17, vehicle_img_left = $18, vehicle_img_right = $19, vehicle_img_back = $20,
            tax_expiry_date = $21::date, tax_image_url = $22, prb_expiry_date = $23::date, prb_image_url = $24,
            equipment_shipping_address = COALESCE($25, equipment_shipping_address),
            application_type = $26, approval_status = $27, updated_at = NOW()
         WHERE account_id = $28
         RETURNING *`,
        [
          b.citizen_id,
          b.full_name,
          b.phone || "",
          b.avatar_url || null,
          b.license_type,
          b.license_no || "",
          b.license_expiry_date,
          b.license_image_url,
          b.vehicle_type,
          serviceCategory,
          b.vehicle_brand,
          b.vehicle_model || "",
          parseInt(b.vehicle_reg_year, 10),
          b.vehicle_reg_type,
          b.license_plate,
          b.license_plate_province || "",
          b.vehicle_img_front,
          b.vehicle_img_left,
          b.vehicle_img_right,
          b.vehicle_img_back,
          b.tax_expiry_date,
          b.tax_image_url,
          b.prb_expiry_date,
          b.prb_image_url,
          b.equipment_shipping_address || null,
          nextAppType,
          nextStatus,
          b.account_id,
        ]
      );
      return res.json({
        success: true,
        message: "ส่งข้อมูลแก้ไขเรียบร้อยแล้ว รอเจ้าหน้าที่ตรวจสอบ",
        shipper: upd.rows[0],
      });
    }

    const shipperCode = `BRS-${getThaiYearBE()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const ins = await pool.query(
      `INSERT INTO shipper_profiles (
          shipper_code, account_id, citizen_id, full_name, phone, avatar_url,
          license_type, license_no, license_expiry_date, license_image_url,
          vehicle_type, service_category, vehicle_brand, vehicle_model,
          vehicle_reg_year, vehicle_reg_type, license_plate, license_plate_province,
          vehicle_img_front, vehicle_img_left, vehicle_img_right, vehicle_img_back,
          tax_expiry_date, tax_image_url, prb_expiry_date, prb_image_url,
          equipment_shipping_address, application_type, approval_status
       ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10,
          $11,$12,$13,$14,$15,$16,$17,$18,
          $19,$20,$21,$22,$23::date,$24,$25::date,$26,
          $27,'NEW','PENDING_REVIEW'
       ) RETURNING *`,
      [
        shipperCode,
        b.account_id,
        b.citizen_id,
        b.full_name,
        b.phone || "",
        b.avatar_url || null,
        b.license_type,
        b.license_no || "",
        b.license_expiry_date,
        b.license_image_url,
        b.vehicle_type,
        serviceCategory,
        b.vehicle_brand,
        b.vehicle_model || "",
        parseInt(b.vehicle_reg_year, 10),
        b.vehicle_reg_type,
        b.license_plate,
        b.license_plate_province || "",
        b.vehicle_img_front,
        b.vehicle_img_left,
        b.vehicle_img_right,
        b.vehicle_img_back,
        b.tax_expiry_date,
        b.tax_image_url,
        b.prb_expiry_date,
        b.prb_image_url,
        b.equipment_shipping_address || "",
      ]
    );
    res.json({
      success: true,
      message: "ส่งคำขอลงทะเบียนบ้านเรา Shipper เรียบร้อยแล้ว",
      shipper: ins.rows[0],
    });
  } catch (err) {
    console.error("POST /shipper/register error:", err);
    res.status(500).json({ success: false, message: err.message || "ลงทะเบียนไม่สำเร็จ" });
  }
});

// ============================================================================
// 2B. ระบบจัดการกองรถ / อู่แท็กซี่ให้เช่า / ระบุคนขับ & PIN 6 หลัก
// ============================================================================
router.get("/shipper/fleet/my-vehicles", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id } = req.query;
    if (!account_id) return res.json({ success: true, vehicles: [] });

    const q = await pool.query(
      `SELECT vehicle_id, shipper_id, owner_account_id, vehicle_type, vehicle_brand,
              license_plate, license_plate_province, vehicle_img_front, vehicle_img_back,
              tax_expiry_date, prb_expiry_date, base_lat, base_lng, base_address,
              assignment_mode, driver_account_id, driver_citizen_id, driver_full_name,
              driver_phone, driver_avatar_url, driver_license_type, driver_license_expiry_date,
              rent_start_at, rent_end_at, shift_start_time, shift_end_time,
              rental_rate_amount, rental_rate_unit, approval_status, is_online, created_at
       FROM shipper_vehicles
       WHERE owner_account_id = $1
       ORDER BY created_at DESC`,
      [String(account_id)]
    );
    res.json({ success: true, vehicles: q.rows });
  } catch (err) {
    console.error("GET /shipper/fleet/my-vehicles error:", err);
    res.status(500).json({ success: false, message: "โหลดข้อมูลกองรถไม่สำเร็จ" });
  }
});

router.post("/shipper/fleet/add-vehicle", async (req, res) => {
  try {
    const pool = getPool(req);
    const b = req.body || {};
    if (!b.owner_account_id || !b.license_plate || !b.driver_citizen_id || !b.driver_pin) {
      return res.status(400).json({ success: false, message: "ข้อมูลรถ ผู้ขับ หรือ PIN ไม่ครบถ้วน" });
    }

    const pinHash = hashDriverPin(b.driver_pin);
    const ins = await pool.query(
      `INSERT INTO shipper_vehicles (
        shipper_id, owner_account_id, vehicle_type, vehicle_brand,
        license_plate, license_plate_province, vehicle_img_front, vehicle_img_back,
        tax_expiry_date, prb_expiry_date, base_lat, base_lng, base_address,
        assignment_mode, driver_account_id, driver_citizen_id, driver_full_name,
        driver_phone, driver_avatar_url, driver_license_type, driver_license_expiry_date,
        driver_license_image_url, driver_pin_hash,
        rent_start_at, rent_end_at, shift_start_time, shift_end_time,
        rental_rate_amount, rental_rate_unit, approval_status
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,'PENDING_REVIEW'
      ) RETURNING *`,
      [
        b.shipper_id || null,
        String(b.owner_account_id),
        b.vehicle_type || "SEDAN",
        b.vehicle_brand || "Toyota",
        String(b.license_plate).trim(),
        String(b.license_plate_province || "").trim(),
        b.vehicle_img_front || null,
        b.vehicle_img_back || null,
        b.tax_expiry_date || null,
        b.prb_expiry_date || null,
        b.base_lat ? Number(b.base_lat) : null,
        b.base_lng ? Number(b.base_lng) : null,
        b.base_address || null,
        b.assignment_mode || "OWNER",
        b.driver_account_id || null,
        String(b.driver_citizen_id).replace(/\D/g, ""),
        String(b.driver_full_name).trim(),
        String(b.driver_phone || "").replace(/\D/g, ""),
        b.driver_avatar_url || null,
        b.driver_license_type || null,
        b.driver_license_expiry_date || null,
        b.driver_license_image_url || null,
        pinHash,
        b.rent_start_at || null,
        b.rent_end_at || null,
        b.shift_start_time || null,
        b.shift_end_time || null,
        Number(b.rental_rate_amount || 0),
        b.rental_rate_unit || "DAY",
      ]
    );

    const veh = ins.rows[0];
    await pool.query(
      `INSERT INTO shipper_vehicle_driver_logs (
        vehicle_id, owner_account_id, assignment_mode, driver_citizen_id, driver_full_name,
        driver_phone, rent_start_at, rent_end_at, shift_start_time, shift_end_time,
        rental_rate_amount, rental_rate_unit, status
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ACTIVE')`,
      [
        veh.vehicle_id,
        veh.owner_account_id,
        veh.assignment_mode,
        veh.driver_citizen_id,
        veh.driver_full_name,
        veh.driver_phone,
        veh.rent_start_at,
        veh.rent_end_at,
        veh.shift_start_time,
        veh.shift_end_time,
        veh.rental_rate_amount,
        veh.rental_rate_unit,
      ]
    );

    res.json({ success: true, vehicle: veh, message: "เพิ่มรถและตั้ง PIN คนขับเรียบร้อยแล้ว" });
  } catch (err) {
    console.error("POST /shipper/fleet/add-vehicle error:", err);
    res.status(500).json({ success: false, message: "เพิ่มรถไม่สำเร็จ" });
  }
});

router.post("/shipper/fleet/assign-driver", async (req, res) => {
  try {
    const pool = getPool(req);
    const b = req.body || {};
    if (!b.vehicle_id || !b.owner_account_id || !b.driver_citizen_id || !b.driver_pin) {
      return res.status(400).json({ success: false, message: "ข้อมูลไม่ครบถ้วน" });
    }

    const pinHash = hashDriverPin(b.driver_pin);
    const upd = await pool.query(
      `UPDATE shipper_vehicles
       SET assignment_mode = $1,
           driver_account_id = $2,
           driver_citizen_id = $3,
           driver_full_name = $4,
           driver_phone = $5,
           driver_avatar_url = COALESCE($6, driver_avatar_url),
           driver_license_type = COALESCE($7, driver_license_type),
           driver_license_expiry_date = COALESCE($8, driver_license_expiry_date),
           driver_license_image_url = COALESCE($9, driver_license_image_url),
           driver_pin_hash = $10,
           rent_start_at = $11,
           rent_end_at = $12,
           shift_start_time = $13,
           shift_end_time = $14,
           rental_rate_amount = $15,
           rental_rate_unit = $16,
           base_lat = COALESCE($17, base_lat),
           base_lng = COALESCE($18, base_lng),
           updated_at = NOW()
       WHERE vehicle_id = $19 AND owner_account_id = $20
       RETURNING *`,
      [
        b.assignment_mode || "OWNER",
        b.driver_account_id || null,
        String(b.driver_citizen_id).replace(/\D/g, ""),
        String(b.driver_full_name).trim(),
        String(b.driver_phone || "").replace(/\D/g, ""),
        b.driver_avatar_url || null,
        b.driver_license_type || null,
        b.driver_license_expiry_date || null,
        b.driver_license_image_url || null,
        pinHash,
        b.rent_start_at || null,
        b.rent_end_at || null,
        b.shift_start_time || null,
        b.shift_end_time || null,
        Number(b.rental_rate_amount || 0),
        b.rental_rate_unit || "DAY",
        b.base_lat ? Number(b.base_lat) : null,
        b.base_lng ? Number(b.base_lng) : null,
        b.vehicle_id,
        String(b.owner_account_id),
      ]
    );

    if (upd.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบรถคันนี้ในสังกัดของคุณ" });
    }

    const veh = upd.rows[0];
    await pool.query(
      `UPDATE shipper_vehicle_driver_logs SET status = 'REVOKED' WHERE vehicle_id = $1 AND status = 'ACTIVE'`,
      [veh.vehicle_id]
    );
    await pool.query(
      `INSERT INTO shipper_vehicle_driver_logs (
        vehicle_id, owner_account_id, assignment_mode, driver_citizen_id, driver_full_name,
        driver_phone, rent_start_at, rent_end_at, shift_start_time, shift_end_time,
        rental_rate_amount, rental_rate_unit, status
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ACTIVE')`,
      [
        veh.vehicle_id,
        veh.owner_account_id,
        veh.assignment_mode,
        veh.driver_citizen_id,
        veh.driver_full_name,
        veh.driver_phone,
        veh.rent_start_at,
        veh.rent_end_at,
        veh.shift_start_time,
        veh.shift_end_time,
        veh.rental_rate_amount,
        veh.rental_rate_unit,
      ]
    );

    res.json({
      success: true,
      vehicle: veh,
      message: "อัปเดตผู้ขับขี่ สัญญาเช่า และรหัส PIN เรียบร้อยแล้ว",
    });
  } catch (err) {
    console.error("POST /shipper/fleet/assign-driver error:", err);
    res.status(500).json({ success: false, message: "อัปเดตผู้ขับขี่ไม่สำเร็จ" });
  }
});

router.post("/shipper/fleet/verify-driver-pin", async (req, res) => {
  try {
    const pool = getPool(req);
    const { vehicle_id, driver_pin } = req.body || {};
    if (!vehicle_id || !driver_pin) {
      return res.status(400).json({ success: false, message: "กรุณาระบุรถและรหัส PIN 6 หลัก" });
    }

    const q = await pool.query(`SELECT * FROM shipper_vehicles WHERE vehicle_id = $1`, [vehicle_id]);
    if (q.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบข้อมูลรถ" });
    }
    const veh = q.rows[0];

    if (veh.driver_pin_hash !== hashDriverPin(driver_pin)) {
      return res.status(401).json({ success: false, message: "รหัส PIN 6 หลักไม่ถูกต้อง" });
    }

    if (veh.assignment_mode === "RENTAL" && veh.rent_end_at) {
      if (new Date(veh.rent_end_at).getTime() < Date.now()) {
        return res.status(403).json({
          success: false,
          message: "สัญญาเช่ารถคันนี้หมดเวลาแล้ว กรุณาติดต่อเจ้าของอู่เพื่อต่อเวลาเช่าครับ",
        });
      }
    }

    res.json({
      success: true,
      driver: {
        vehicle_id: veh.vehicle_id,
        license_plate: veh.license_plate,
        driver_full_name: veh.driver_full_name,
        driver_avatar_url: veh.driver_avatar_url,
        assignment_mode: veh.assignment_mode,
        rent_end_at: veh.rent_end_at,
      },
      message: `ยืนยันตัวตนสำเร็จ สวัสดีครับ คุณ${veh.driver_full_name}`,
    });
  } catch (err) {
    console.error("POST /shipper/fleet/verify-driver-pin error:", err);
    res.status(500).json({ success: false, message: "ตรวจสอบ PIN ไม่สำเร็จ" });
  }
});

// ============================================================================
// 3. ชำระค่าสมัครแรกเข้า (3,500) และต่ออายุรายปี (500) ผ่าน Banrao Wallet
// ============================================================================
router.post("/shipper/pay-registration", async (req, res) => {
  const { account_id, equipment_shipping_address } = req.body || {};
  if (!account_id) return res.status(400).json({ success: false, message: "ต้องระบุ account_id" });

  const pool = getPool(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pRes = await client.query(
      `SELECT * FROM shipper_profiles WHERE account_id = $1 FOR UPDATE`,
      [account_id]
    );
    if (pRes.rowCount === 0) throw new Error("ไม่พบข้อมูลการสมัคร Shipper");
    const shipper = pRes.rows[0];
    if (shipper.approval_status !== "APPROVED_WAITING_PAYMENT") {
      throw new Error("คำขอของคุณยังไม่อยู่ในสถานะรอชำระค่าสมัคร");
    }

    const sRes = await client.query(
      `SELECT registration_fee FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`
    );
    const fee = Number(sRes.rows[0]?.registration_fee || 3500);

    const wRes = await client.query(
      `SELECT wallet_id, balance FROM wallets
       WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
       ORDER BY CASE WHEN owner_type IN ('PERSONAL','USER','CITIZEN') THEN 0 ELSE 1 END, created_at ASC
       LIMIT 1 FOR UPDATE`,
      [account_id]
    );
    if (wRes.rowCount === 0) throw new Error("ไม่พบกระเป๋า Banrao Wallet");
    const wallet = wRes.rows[0];
    const balBefore = Number(wallet.balance || 0);
    if (balBefore < fee) {
      throw new Error(`ยอดเงินในกระเป๋าไม่พอ (ต้องชำระ ฿${fee.toLocaleString()})`);
    }

    const balAfter = Number((balBefore - fee).toFixed(2));
    const txRef = `SHP-REG-${shipper.shipper_code}-${Date.now().toString().slice(-4)}`;

    await client.query(
      `UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2`,
      [balAfter, wallet.wallet_id]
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
        fee,
        balBefore,
        balAfter,
        String(shipper.shipper_id),
        `ชำระค่าสมัครบ้านเรา Shipper (${shipper.shipper_code}) พร้อมชุดอุปกรณ์จัดส่งถึงบ้าน`,
      ]
    );

    const upd = await client.query(
      `UPDATE shipper_profiles
       SET registration_fee_paid = TRUE,
           registration_paid_at = NOW(),
           registration_tx_ref = $1,
           equipment_shipping_address = COALESCE($2, equipment_shipping_address),
           system_expiry_date = ((NOW() AT TIME ZONE 'Asia/Bangkok')::date + INTERVAL '1 year')::date,
           approval_status = 'ACTIVE',
           updated_at = NOW()
       WHERE shipper_id = $3
       RETURNING *`,
      [txRef, equipment_shipping_address || null, shipper.shipper_id]
    );

    await client.query("COMMIT");
    res.json({
      success: true,
      message: "ชำระค่าสมัครเรียบร้อย! เปิดใช้งานระบบรับงานแล้ว",
      shipper: upd.rows[0],
      wallet_balance: balAfter,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// ============================================================================
// 4. Admin Portal: ตั้งค่าราคา/กติกา, ปรับรัศมีด้วย PIN, ตรวจคำขอแบบ Checklist
// ============================================================================
router.get("/admin/shipper/settings", async (req, res) => {
  try {
    const pool = getPool(req);
    const [sRes, rRes] = await Promise.all([
      pool.query(`SELECT * FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`),
      pool.query(
        `SELECT * FROM sys_shipper_radius_rules WHERE is_active = TRUE ORDER BY province_name, amphoe_name, tambon_name`
      ),
    ]);
    res.json({ success: true, settings: sRes.rows[0], radius_rules: rRes.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: "โหลดตั้งค่า Shipper ไม่สำเร็จ" });
  }
});

router.put("/admin/shipper/settings", async (req, res) => {
  try {
    const pool = getPool(req);
    const b = req.body || {};
    const { rows } = await pool.query(
      `UPDATE sys_shipper_settings SET
          registration_fee = COALESCE($1, registration_fee),
          annual_renewal_fee = COALESCE($2, annual_renewal_fee),
          max_complaints_before_ban = COALESCE($3, max_complaints_before_ban),
          max_cancels_per_month = COALESCE($4, max_cancels_per_month),
          cancel_ban_days = COALESCE($5, cancel_ban_days),
          default_radius_km = COALESCE($6, default_radius_km),
          expiry_alert_days = COALESCE($7, expiry_alert_days),
          first_km_base_fee = COALESCE($8, first_km_base_fee),
          price_per_meter = COALESCE($9, price_per_meter),
          eta_buffer_minutes = COALESCE($10, eta_buffer_minutes),
          shipper_gp_percent = COALESCE($11, shipper_gp_percent),
          updated_by = $12, updated_at = NOW()
       WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG'
       RETURNING *`,
      [
        b.registration_fee,
        b.annual_renewal_fee,
        b.max_complaints_before_ban,
        b.max_cancels_per_month,
        b.cancel_ban_days,
        b.default_radius_km,
        b.expiry_alert_days,
        b.first_km_base_fee,
        b.price_per_meter,
        b.eta_buffer_minutes,
        b.shipper_gp_percent,
        String(b.updated_by || "ADMIN"),
      ]
    );
    res.json({ success: true, settings: rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: "บันทึกตั้งค่าไม่สำเร็จ" });
  }
});

router.post("/admin/shipper/radius-rules", async (req, res) => {
  const {
    scope_level,
    province_name,
    amphoe_name = "",
    tambon_name = "",
    radius_km,
    admin_account_id,
    admin_pin,
  } = req.body || {};
  if (!scope_level || !province_name || !radius_km || !admin_pin) {
    return res.status(400).json({ success: false, message: "กรุณาระบุพื้นที่ รัศมี และรหัส PIN Admin" });
  }
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    const okPin = await verifyAdminPin(client, admin_account_id, admin_pin);
    if (!okPin) return res.status(403).json({ success: false, message: "รหัส PIN Admin ไม่ถูกต้อง" });

    const { rows } = await client.query(
      `INSERT INTO sys_shipper_radius_rules (scope_level, province_name, amphoe_name, tambon_name, radius_km, updated_by_admin_id, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (scope_level, province_name, amphoe_name, tambon_name)
       DO UPDATE SET radius_km = EXCLUDED.radius_km, updated_by_admin_id = EXCLUDED.updated_by_admin_id, updated_at = NOW()
       RETURNING *`,
      [
        scope_level,
        province_name,
        amphoe_name,
        tambon_name,
        Number(radius_km),
        String(admin_account_id || "ADMIN"),
      ]
    );
    res.json({ success: true, rule: rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

router.get("/admin/shipper/applications", async (req, res) => {
  try {
    const pool = getPool(req);
    const { application_type, approval_status } = req.query;
    const conds = [];
    const params = [];
    if (application_type) {
      params.push(application_type);
      conds.push(`application_type = $${params.length}`);
    }
    if (approval_status) {
      params.push(approval_status);
      conds.push(`approval_status = $${params.length}`);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const { rows } = await pool.query(
      `SELECT * FROM shipper_profiles ${where} ORDER BY updated_at DESC`,
      params
    );
    res.json({ success: true, applications: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: "โหลดคำขอสมัครไม่สำเร็จ" });
  }
});

router.post("/admin/shipper/applications/:shipper_id/review", async (req, res) => {
  try {
    const pool = getPool(req);
    const {
      action,
      review_checklist_json = {},
      admin_review_note = "",
      admin_account_id = "ADMIN",
    } = req.body || {};
    const nextStatus = action === "APPROVE" ? "APPROVED_WAITING_PAYMENT" : "NEEDS_REVISION";

    const { rows } = await pool.query(
      `UPDATE shipper_profiles
       SET approval_status = $1,
           review_checklist_json = $2::jsonb,
           admin_review_note = $3,
           reviewed_by_admin_id = $4,
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE shipper_id = $5
       RETURNING *`,
      [
        nextStatus,
        JSON.stringify(review_checklist_json),
        admin_review_note,
        String(admin_account_id),
        req.params.shipper_id,
      ]
    );
    res.json({ success: true, shipper: rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: "บันทึกผลตรวจเอกสารไม่สำเร็จ" });
  }
});

// ============================================================================
// 5. กระดานรับงานแยกตามประเภทรถ + หักเงินประกันสินค้า + ปิดออเดอร์ COMPLETED
// ============================================================================
router.get("/shipper/jobs/board", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id, category } = req.query;

    const [pRes, sRes] = await Promise.all([
      pool.query(`SELECT * FROM shipper_profiles WHERE account_id = $1 LIMIT 1`, [account_id]),
      pool.query(`SELECT * FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`),
    ]);
    const shipper = pRes.rows[0] || null;
    const settings = sRes.rows[0] || { expiry_alert_days: 30, default_radius_km: 15 };
    const compliance = shipper
      ? evaluateShipperCompliance(shipper, settings)
      : { can_accept_jobs: false, blockers: ["ยังไม่ได้ลงทะเบียน Shipper"], warnings: [] };

    const jobCat = category || shipper?.service_category || "FOOD_DELIVERY";
    const jobsRes = await pool.query(
      `SELECT j.*, s.shop_name, s.phone AS shop_phone
       FROM shipper_job_board j
       LEFT JOIN shops s ON s.shop_id = j.shop_id
       WHERE j.status = 'OPEN'
         AND j.job_category = $1
         AND (j.preferred_shipper_id IS NULL OR j.preferred_shipper_id = $2::uuid)
       ORDER BY (CASE WHEN j.preferred_shipper_id = $2::uuid THEN 0 ELSE 1 END), j.created_at DESC
       LIMIT 50`,
      [jobCat, shipper?.shipper_id || null]
    );

    const activeRes = shipper
      ? await pool.query(
          `SELECT j.*, s.shop_name, s.phone AS shop_phone
           FROM shipper_job_board j
           LEFT JOIN shops s ON s.shop_id = j.shop_id
           WHERE j.assigned_shipper_id = $1 AND j.status IN ('ACCEPTED','PICKED_UP','DELIVERING')
           ORDER BY j.accepted_at DESC`,
          [shipper.shipper_id]
        )
      : { rows: [] };

    res.json({
      success: true,
      shipper,
      compliance,
      active_jobs: activeRes.rows,
      open_jobs: jobsRes.rows,
    });
  } catch (err) {
    console.error("GET /shipper/jobs/board error:", err);
    res.status(500).json({ success: false, message: "โหลดกระดานรับงานไม่สำเร็จ" });
  }
});

router.post("/shipper/jobs/:job_id/accept", async (req, res) => {
  const { account_id } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const pRes = await client.query(
      `SELECT * FROM shipper_profiles WHERE account_id = $1 FOR UPDATE`,
      [account_id]
    );
    if (pRes.rowCount === 0) throw new Error("ไม่พบโปรไฟล์ Shipper ของคุณ");
    const shipper = pRes.rows[0];

    const sRes = await client.query(
      `SELECT * FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`
    );
    const settings = sRes.rows[0] || {};
    const comp = evaluateShipperCompliance(shipper, settings);
    if (!comp.can_accept_jobs) throw new Error(comp.blockers[0]);

    const jRes = await client.query(
      `SELECT * FROM shipper_job_board WHERE job_id = $1 FOR UPDATE`,
      [req.params.job_id]
    );
    if (jRes.rowCount === 0) throw new Error("ไม่พบงานนี้ในกระดาน");
    const job = jRes.rows[0];
    if (job.status !== "OPEN") throw new Error("งานนี้มีผู้รับไปแล้ว");

    const collateral = Number(job.item_collateral_amount || 0);
    let colTxRef = null;
    if (collateral > 0) {
      const wRes = await client.query(
        `SELECT wallet_id, balance, COALESCE(locked_balance, 0) AS locked_balance
         FROM wallets WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
         ORDER BY CASE WHEN owner_type IN ('PERSONAL','USER','CITIZEN') THEN 0 ELSE 1 END, created_at ASC
         LIMIT 1 FOR UPDATE`,
        [account_id]
      );
      if (wRes.rowCount === 0) throw new Error("ไม่พบกระเป๋า Banrao Wallet");
      const w = wRes.rows[0];
      const balBefore = Number(w.balance || 0);
      if (balBefore < collateral) {
        throw new Error(
          `ยอดเงินประกันไม่เพียงพอ (ต้องมีอย่างน้อย ฿${collateral.toLocaleString()} เท่ามูลค่าสินค้า)`
        );
      }
      const balAfter = Number((balBefore - collateral).toFixed(2));
      const newLocked = Number((Number(w.locked_balance || 0) + collateral).toFixed(2));
      colTxRef = `COL-LOCK-${job.job_no}`;

      await client.query(
        `UPDATE wallets SET balance = $1, locked_balance = $2, updated_at = NOW() WHERE wallet_id = $3`,
        [balAfter, newLocked, w.wallet_id]
      );
      await client.query(
        `INSERT INTO wallet_transactions (
            wallet_id, account_id, tx_ref, tx_type, direction,
            amount, balance_before, balance_after,
            reference_type, reference_id, counterparty_name, description, status, created_by
         ) VALUES ($1,$2,$3,'SHIPPER_COLLATERAL_HOLD','OUT',$4,$5,$6,'SHIPPER_JOB',$7,'ระบบประกันสินค้าบ้านเรา',$8,'HELD',$2)`,
        [
          w.wallet_id,
          String(account_id),
          colTxRef,
          collateral,
          balBefore,
          balAfter,
          String(job.job_id),
          `กันวงเงินประกันสินค้า งาน #${job.job_no}`,
        ]
      );
    }

    const verifyCode = String(Math.floor(100000 + Math.random() * 900000));
    const updJob = await client.query(
      `UPDATE shipper_job_board
       SET status = 'ACCEPTED',
           assigned_shipper_id = $1,
           assigned_account_id = $2,
           pickup_verify_code = $3,
           collateral_tx_ref = $4,
           collateral_status = $5,
           accepted_at = NOW(),
           updated_at = NOW()
       WHERE job_id = $6
       RETURNING *`,
      [
        shipper.shipper_id,
        account_id,
        verifyCode,
        colTxRef,
        collateral > 0 ? "LOCKED" : "NONE",
        job.job_id,
      ]
    );

    await client.query("COMMIT");
    res.json({
      success: true,
      message: "รับงานสำเร็จ! แสดงรหัสรับงานให้ร้านค้าได้เลย",
      job: updJob.rows[0],
      pickup_verify_code: verifyCode,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

router.post("/shipper/jobs/:job_id/complete", async (req, res) => {
  const { account_id } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const jRes = await client.query(
      `SELECT * FROM shipper_job_board WHERE job_id = $1 FOR UPDATE`,
      [req.params.job_id]
    );
    if (jRes.rowCount === 0) throw new Error("ไม่พบงานนี้");
    const job = jRes.rows[0];
    if (String(job.assigned_account_id) !== String(account_id)) throw new Error("คุณไม่ใช่ผู้รับงานนี้");
    if (job.status === "COMPLETED") throw new Error("งานนี้ส่งสำเร็จไปแล้ว");

    const collateral =
      job.collateral_status === "LOCKED" ? Number(job.item_collateral_amount || 0) : 0;
    const earning = Number(job.shipper_net_earning || 0);
    const totalCredit = Number((collateral + earning).toFixed(2));

    if (totalCredit > 0) {
      const wRes = await client.query(
        `SELECT wallet_id, balance, COALESCE(locked_balance, 0) AS locked_balance
         FROM wallets WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
         ORDER BY CASE WHEN owner_type IN ('PERSONAL','USER','CITIZEN') THEN 0 ELSE 1 END, created_at ASC
         LIMIT 1 FOR UPDATE`,
        [account_id]
      );
      if (wRes.rowCount > 0) {
        const w = wRes.rows[0];
        const balBefore = Number(w.balance || 0);
        const balAfter = Number((balBefore + totalCredit).toFixed(2));
        const newLocked = Math.max(0, Number((Number(w.locked_balance || 0) - collateral).toFixed(2)));
        await client.query(
          `UPDATE wallets SET balance = $1, locked_balance = $2, updated_at = NOW() WHERE wallet_id = $3`,
          [balAfter, newLocked, w.wallet_id]
        );
        await client.query(
          `INSERT INTO wallet_transactions (
              wallet_id, account_id, tx_ref, tx_type, direction,
              amount, balance_before, balance_after,
              reference_type, reference_id, counterparty_name, description, status, created_by
           ) VALUES ($1,$2,$3,'SHIPPER_JOB_COMPLETE','IN',$4,$5,$6,'SHIPPER_JOB',$7,'ระบบบ้านเรา Shipper',$8,'COMPLETED',$2)`,
          [
            w.wallet_id,
            String(account_id),
            `JOB-DONE-${job.job_no}`,
            totalCredit,
            balBefore,
            balAfter,
            String(job.job_id),
            `คืนเงินประกัน ฿${collateral} + ค่าจัดส่ง ฿${earning} งาน #${job.job_no}`,
          ]
        );
      }
    }

    await client.query(
      `UPDATE shipper_job_board SET status = 'COMPLETED', collateral_status = 'RELEASED', completed_at = NOW(), updated_at = NOW() WHERE job_id = $1`,
      [job.job_id]
    );
    await client.query(
      `UPDATE shipper_profiles SET completed_jobs_count = completed_jobs_count + 1, updated_at = NOW() WHERE shipper_id = $1`,
      [job.assigned_shipper_id]
    );

    if (job.ref_order_id) {
      await client.query(
        `UPDATE shop_orders SET status = 'COMPLETED', updated_at = NOW() WHERE order_id::text = $1`,
        [String(job.ref_order_id)]
      );
    }

    await client.query("COMMIT");
    res.json({
      success: true,
      message: "ส่งสินค้าสำเร็จ! คืนเงินประกันและโอนค่าส่งเข้ากระเป๋าแล้ว",
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

router.post("/shipper/jobs/:job_id/cancel", async (req, res) => {
  const { account_id, reason = "ยกเลิกงานหลังกดรับ" } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const jRes = await client.query(
      `SELECT * FROM shipper_job_board WHERE job_id = $1 FOR UPDATE`,
      [req.params.job_id]
    );
    if (jRes.rowCount === 0) throw new Error("ไม่พบงานนี้");
    const job = jRes.rows[0];
    if (String(job.assigned_account_id) !== String(account_id)) {
      throw new Error("คุณไม่มีสิทธิ์ยกเลิกงานนี้");
    }

    if (job.collateral_status === "LOCKED" && Number(job.item_collateral_amount) > 0) {
      const col = Number(job.item_collateral_amount);
      await client.query(
        `UPDATE wallets SET balance = balance + $1, locked_balance = GREATEST(0, COALESCE(locked_balance,0) - $1), updated_at = NOW()
         WHERE account_id = $2 AND (status IS NULL OR status = 'ACTIVE')`,
        [col, account_id]
      );
    }

    await client.query(
      `UPDATE shipper_job_board
       SET status = 'OPEN', assigned_shipper_id = NULL, assigned_account_id = NULL,
           pickup_verify_code = NULL, collateral_status = 'NONE', updated_at = NOW()
       WHERE job_id = $1`,
      [job.job_id]
    );

    await client.query(
      `INSERT INTO shipper_cancellation_logs (shipper_id, job_id, reason) VALUES ($1,$2,$3)`,
      [job.assigned_shipper_id, job.job_id, reason]
    );

    const monthStr = getThaiTodayYMD().slice(0, 7);
    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM shipper_cancellation_logs WHERE shipper_id = $1 AND cancelled_month_th = $2`,
      [job.assigned_shipper_id, monthStr]
    );
    const sRes = await client.query(
      `SELECT max_cancels_per_month, cancel_ban_days FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`
    );
    const maxCancels = Number(sRes.rows[0]?.max_cancels_per_month || 3);
    const banDays = Number(sRes.rows[0]?.cancel_ban_days || 30);
    const cancelsThisMonth = cntRes.rows[0].cnt;

    let banned = false;
    if (cancelsThisMonth >= maxCancels) {
      banned = true;
      await client.query(
        `UPDATE shipper_profiles
         SET monthly_cancel_count = $1,
             approval_status = 'SUSPENDED',
             suspended_until = NOW() + ($2 || ' days')::interval,
             ban_reason = $3,
             updated_at = NOW()
         WHERE shipper_id = $4`,
        [
          cancelsThisMonth,
          String(banDays),
          `ยกเลิกงานครบ ${cancelsThisMonth} ครั้งในเดือนเดียว (ระงับ ${banDays} วัน)`,
          job.assigned_shipper_id,
        ]
      );
    } else {
      await client.query(
        `UPDATE shipper_profiles SET monthly_cancel_count = $1, updated_at = NOW() WHERE shipper_id = $2`,
        [cancelsThisMonth, job.assigned_shipper_id]
      );
    }

    await client.query("COMMIT");
    res.json({
      success: true,
      cancels_this_month: cancelsThisMonth,
      banned,
      message: banned
        ? `ยกเลิกงานครบ ${maxCancels} ครั้งในเดือนนี้ ระบบระงับสิทธิ์รับงาน ${banDays} วัน`
        : `ยกเลิกงานแล้ว (เดือนนี้ยกเลิกไปแล้ว ${cancelsThisMonth}/${maxCancels} ครั้ง)`,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// ============================================================================
// 6. ประวัติรับงาน, ให้คะแนน/ร้องเรียน (3 ครั้งตัดสิทธิ์), และผู้ให้บริการที่พอใจ
// ============================================================================
router.get("/shipper/jobs/history", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id } = req.query;
    const { rows } = await pool.query(
      `SELECT j.*, r.rating, r.is_complaint, r.comment AS review_comment
       FROM shipper_job_board j
       LEFT JOIN shipper_reviews_complaints r ON r.job_id = j.job_id
       WHERE j.assigned_account_id = $1 AND j.status IN ('COMPLETED','CANCELLED')
       ORDER BY j.updated_at DESC LIMIT 50`,
      [account_id]
    );
    res.json({ success: true, history: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: "โหลดประวัติงานไม่สำเร็จ" });
  }
});

router.post("/shipper/jobs/:job_id/review", async (req, res) => {
  const { customer_account_id, rating = 5, is_complaint = false, comment = "" } = req.body || {};
  const pool = getPool(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const jRes = await client.query(
      `SELECT assigned_shipper_id FROM shipper_job_board WHERE job_id = $1`,
      [req.params.job_id]
    );
    if (jRes.rowCount === 0 || !jRes.rows[0].assigned_shipper_id) {
      throw new Error("ไม่พบข้อมูลผู้ให้บริการของงานนี้");
    }
    const shipperId = jRes.rows[0].assigned_shipper_id;

    await client.query(
      `INSERT INTO shipper_reviews_complaints (job_id, shipper_id, customer_account_id, rating, is_complaint, comment)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        req.params.job_id,
        shipperId,
        customer_account_id,
        Math.min(5, Math.max(1, Number(rating))),
        Boolean(is_complaint),
        comment,
      ]
    );

    const statRes = await client.query(
      `SELECT AVG(rating)::numeric(3,2) AS avg_r, COUNT(*)::int AS cnt_r,
              COUNT(*) FILTER (WHERE is_complaint = TRUE)::int AS comp_cnt
       FROM shipper_reviews_complaints WHERE shipper_id = $1`,
      [shipperId]
    );
    const sRes = await client.query(
      `SELECT max_complaints_before_ban FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`
    );
    const maxComp = Number(sRes.rows[0]?.max_complaints_before_ban || 3);
    const { avg_r, cnt_r, comp_cnt } = statRes.rows[0];

    const isBanned = comp_cnt >= maxComp;
    await client.query(
      `UPDATE shipper_profiles
       SET rating_avg = $1, rating_count = $2, complaint_count = $3,
           approval_status = CASE WHEN $4 THEN 'BANNED' ELSE approval_status END,
           ban_reason = CASE WHEN $4 THEN 'ถูกร้องเรียนพฤติกรรมไม่ดีครบ ' || $3 || ' ครั้ง' ELSE ban_reason END,
           updated_at = NOW()
       WHERE shipper_id = $5`,
      [avg_r, cnt_r, comp_cnt, isBanned, shipperId]
    );

    await client.query("COMMIT");
    res.json({
      success: true,
      rating_avg: avg_r,
      complaint_count: comp_cnt,
      banned: isBanned,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

router.post("/shipper/favorites/toggle", async (req, res) => {
  try {
    const pool = getPool(req);
    const { customer_account_id, shipper_id } = req.body || {};
    const exist = await pool.query(
      `SELECT fav_id FROM shipper_favorite_drivers WHERE customer_account_id = $1 AND shipper_id = $2`,
      [customer_account_id, shipper_id]
    );
    if (exist.rowCount > 0) {
      await pool.query(`DELETE FROM shipper_favorite_drivers WHERE fav_id = $1`, [
        exist.rows[0].fav_id,
      ]);
      return res.json({ success: true, is_favorite: false });
    }
    await pool.query(
      `INSERT INTO shipper_favorite_drivers (customer_account_id, shipper_id) VALUES ($1,$2)`,
      [customer_account_id, shipper_id]
    );
    res.json({ success: true, is_favorite: true });
  } catch (err) {
    res.status(500).json({ success: false, message: "บันทึกผู้ให้บริการที่พอใจไม่สำเร็จ" });
  }
});

// ============================================================================
// 7. คำนวณระยะทางเป็น "เมตร" (กม.แรกมีราคาเริ่มต้น + เมตรถัดไปคิดเป็นเมตร)
// ============================================================================
function calcDistanceMeters(lat1, lng1, lat2, lng2) {
  if (!lat1 || !lng1 || !lat2 || !lng2) return 1000;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) *
      Math.cos(toRad(Number(lat2))) *
      Math.sin(dLng / 2) ** 2;
  return Math.max(100, Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))));
}

function calcMeterDeliveryPricing(distanceMeters, settings) {
  const firstKmBase = Number(settings?.first_km_base_fee ?? 25);
  const perMeter = Number(settings?.price_per_meter ?? 0.01);
  const gpPercent = Number(settings?.shipper_gp_percent ?? 15);
  const bufferMin = Number(settings?.eta_buffer_minutes ?? 5);

  const extraMeters = Math.max(0, distanceMeters - 1000);
  const deliveryFee = Number((firstKmBase + extraMeters * perMeter).toFixed(2));
  const shipperNetEarning = Number((deliveryFee * (1 - gpPercent / 100)).toFixed(2));
  const travelMinutes = Math.max(3, Math.ceil(distanceMeters / 500));
  const etaMinutes = travelMinutes + bufferMin;

  return {
    distance_meters: distanceMeters,
    distance_km: Number((distanceMeters / 1000).toFixed(2)),
    delivery_fee: deliveryFee,
    shipper_net_earning: shipperNetEarning,
    eta_minutes: etaMinutes,
  };
}

// ============================================================================
// 8. ร้านค้ากด "แพ็คเสร็จ -> ส่งเข้ากระดานไรเดอร์" (ดึงข้อมูลร้านเต็ม + คิดค่าส่งเป็นเมตร)
// ============================================================================
router.post("/shipper/jobs/dispatch-from-order", async (req, res) => {
  const { order_id, preferred_shipper_id = null } = req.body || {};
  if (!order_id) return res.status(400).json({ success: false, message: "ต้องระบุ order_id" });

  try {
    const pool = getPool(req);

    const dup = await pool.query(
      `SELECT * FROM shipper_job_board WHERE ref_order_id = $1 AND status <> 'CANCELLED' LIMIT 1`,
      [String(order_id)]
    );
    if (dup.rowCount > 0) {
      return res.json({ success: true, already_dispatched: true, job: dup.rows[0] });
    }

    const ordRes = await pool.query(
      `SELECT o.*,
              s.shop_name, s.address AS shop_address, s.phone AS shop_phone,
              s.lat AS shop_lat, s.lng AS shop_lng, s.logo_url AS shop_logo_url,
              (
                SELECT cpm.image_url FROM user_accounts ua
                JOIN citizen_profiles_media cpm ON cpm.profile_id = ua.profile_id AND cpm.is_active = TRUE
                WHERE ua.account_id = o.buyer_account_id
                ORDER BY cpm.uploaded_at DESC LIMIT 1
              ) AS customer_avatar_url
       FROM shop_orders o
       JOIN shops s ON s.shop_id = o.shop_id
       WHERE o.order_id::text = $1 LIMIT 1`,
      [String(order_id)]
    );
    if (ordRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบคำสั่งซื้อ" });
    }
    const o = ordRes.rows[0];

    const sRes = await pool.query(
      `SELECT * FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`
    );
    const settings = sRes.rows[0] || {};

    const distMeters = calcDistanceMeters(o.shop_lat, o.shop_lng, o.delivery_lat, o.delivery_lng);
    const pricing = calcMeterDeliveryPricing(distMeters, settings);
    const jobNo = `JOB-${String(o.order_no || Date.now()).replace(/[^A-Z0-9-]/gi, "")}`;

    const ins = await pool.query(
      `INSERT INTO shipper_job_board (
          job_no, job_category, required_vehicle_types, ref_order_id, shop_id,
          customer_account_id, preferred_shipper_id,
          pickup_name, pickup_address, pickup_lat, pickup_lng, shop_logo_url, shop_phone,
          dropoff_name, dropoff_address, dropoff_lat, dropoff_lng, customer_avatar_url,
          distance_km, distance_meters, item_collateral_amount,
          delivery_fee, shipper_net_earning, eta_minutes, status
       ) VALUES (
          $1, 'FOOD_DELIVERY', ARRAY['MOTORCYCLE','SEDAN'], $2, $3,
          $4, $5,
          $6, $7, $8, $9, $10, $11,
          $12, $13, $14, $15, $16,
          $17, $18, $19,
          $20, $21, $22, 'OPEN'
       ) RETURNING *`,
      [
        jobNo,
        String(o.order_id),
        o.shop_id,
        o.buyer_account_id,
        preferred_shipper_id || null,
        o.shop_name,
        o.shop_address || "-",
        o.shop_lat,
        o.shop_lng,
        o.shop_logo_url || null,
        o.shop_phone || "",
        o.buyer_name || "ลูกค้าบ้านเรา",
        o.delivery_address || "-",
        o.delivery_lat,
        o.delivery_lng,
        o.customer_avatar_url || null,
        pricing.distance_km,
        pricing.distance_meters,
        Number(o.subtotal_amount || 0),
        pricing.delivery_fee,
        pricing.shipper_net_earning,
        pricing.eta_minutes,
      ]
    );

    res.json({ success: true, job: ins.rows[0], pricing });
  } catch (err) {
    console.error("POST /shipper/jobs/dispatch-from-order error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ============================================================================
// 9. ร้านค้าสแกน QR / กรอกรหัสรับงาน -> ดึงหน้าคนขับ + ข้อมูลรถ + รายการสินค้าให้ตรวจ
// ============================================================================
router.get("/shipper/jobs/verify-qr/:code", async (req, res) => {
  try {
    const pool = getPool(req);
    const code = String(req.params.code || "").trim();
    const { shop_id } = req.query;

    const q = await pool.query(
      `SELECT j.*,
              sp.shipper_code, sp.full_name AS shipper_name, sp.phone AS shipper_phone,
              sp.avatar_url AS shipper_avatar_url, sp.vehicle_type, sp.vehicle_brand,
              sp.vehicle_model, sp.license_plate, sp.license_plate_province, sp.rating_avg
       FROM shipper_job_board j
       JOIN shipper_profiles sp ON sp.shipper_id = j.assigned_shipper_id
       WHERE j.pickup_verify_code = $1
         AND ($2::text = '' OR j.shop_id::text = $2::text)
       ORDER BY j.accepted_at DESC LIMIT 1`,
      [code, String(shop_id || "")]
    );

    if (q.rowCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "ไม่พบรหัสรับงานนี้ หรือไม่ใช่รหัสของร้านคุณ" });
    }
    const job = q.rows[0];

    let items = [];
    if (job.ref_order_id) {
      const itRes = await pool.query(
        `SELECT item_name, quantity, unit_price, total_price FROM shop_order_items WHERE order_id::text = $1`,
        [String(job.ref_order_id)]
      );
      items = itRes.rows;
    }

    res.json({ success: true, job, items });
  } catch (err) {
    res.status(500).json({ success: false, message: "ตรวจสอบรหัสรับงานไม่สำเร็จ" });
  }
});

router.post("/shipper/jobs/:job_id/shop-handover", async (req, res) => {
  const { face_verified, shop_handover_photo_url } = req.body || {};
  if (!face_verified) {
    return res
      .status(400)
      .json({ success: false, message: "กรุณาติ๊กยืนยันว่าคนรับสินค้าหน้าตรงกับระบบก่อนส่งมอบ" });
  }
  if (!shop_handover_photo_url) {
    return res
      .status(400)
      .json({ success: false, message: "กรุณาถ่ายรูปขณะส่งมอบสินค้าให้คนขับ" });
  }

  try {
    const pool = getPool(req);
    const upd = await pool.query(
      `UPDATE shipper_job_board
       SET shop_face_verified = TRUE,
           shop_handover_photo_url = $1,
           shop_handover_at = NOW(),
           status = 'PICKED_UP',
           eta_deadline_at = NOW() + (eta_minutes || ' minutes')::interval,
           updated_at = NOW()
       WHERE job_id = $2
       RETURNING *`,
      [shop_handover_photo_url, req.params.job_id]
    );
    if (upd.rowCount === 0) return res.status(404).json({ success: false, message: "ไม่พบงานนี้" });

    const job = upd.rows[0];
    if (job.ref_order_id) {
      await pool.query(
        `UPDATE shop_orders SET status = 'DELIVERING', updated_at = NOW() WHERE order_id::text = $1`,
        [String(job.ref_order_id)]
      );
    }

    res.json({
      success: true,
      message: "ยืนยันส่งมอบสินค้าให้ Shipper แล้ว! ระบบเริ่มนับถอยหลังแจ้งลูกค้าทันที",
      job,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/shipper/jobs/:job_id/shipper-pickup", async (req, res) => {
  const { account_id, shipper_pickup_photo_url } = req.body || {};
  if (!shipper_pickup_photo_url) {
    return res
      .status(400)
      .json({ success: false, message: "กรุณาถ่ายรูปสินค้าที่รับจากร้านเพื่อเป็นหลักฐาน" });
  }

  try {
    const pool = getPool(req);
    const upd = await pool.query(
      `UPDATE shipper_job_board
       SET shipper_pickup_photo_url = $1,
           picked_up_at = NOW(),
           status = 'DELIVERING',
           eta_deadline_at = COALESCE(eta_deadline_at, NOW() + (eta_minutes || ' minutes')::interval),
           updated_at = NOW()
       WHERE job_id = $2 AND assigned_account_id::text = $3
       RETURNING *`,
      [shipper_pickup_photo_url, req.params.job_id, String(account_id)]
    );
    if (upd.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบงานนี้ของคุณ" });
    }

    res.json({
      success: true,
      message: "บันทึกภาพรับสินค้าแล้ว! เริ่มนำส่งลูกค้าได้เลย",
      job: upd.rows[0],
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ============================================================================
// 10. อัปเดตพิกัดเรียลไทม์ (คนขับ & ลูกค้า) + ดึงข้อมูลติดตามสำหรับปุ่มลอยและแผนที่
// ============================================================================
router.post("/shipper/jobs/:job_id/live-location", async (req, res) => {
  const { role, lat, lng } = req.body || {};
  if (!lat || !lng) return res.status(400).json({ success: false, message: "ต้องระบุพิกัด lat/lng" });

  try {
    const pool = getPool(req);
    const colLat = role === "CUSTOMER" ? "customer_live_lat" : "shipper_live_lat";
    const colLng = role === "CUSTOMER" ? "customer_live_lng" : "shipper_live_lng";

    await pool.query(
      `UPDATE shipper_job_board
       SET ${colLat} = $1, ${colLng} = $2, last_location_at = NOW()
       WHERE job_id = $3`,
      [Number(lat), Number(lng), req.params.job_id]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: "อัปเดตพิกัดไม่สำเร็จ" });
  }
});

router.get("/shipper/customer/active-deliveries", async (req, res) => {
  try {
    const pool = getPool(req);
    const { account_id } = req.query;
    if (!account_id) return res.json({ success: true, deliveries: [] });

    const { rows } = await pool.query(
      `SELECT j.*,
              sp.shipper_code, sp.full_name AS shipper_name, sp.phone AS shipper_phone,
              sp.avatar_url AS shipper_avatar_url, sp.vehicle_type, sp.vehicle_brand,
              sp.license_plate, sp.rating_avg
       FROM shipper_job_board j
       LEFT JOIN shipper_profiles sp ON sp.shipper_id = j.assigned_shipper_id
       WHERE j.customer_account_id::text = $1
         AND j.status IN ('ACCEPTED','PICKED_UP','DELIVERING')
       ORDER BY j.updated_at DESC`,
      [String(account_id)]
    );
    res.json({ success: true, deliveries: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: "โหลดสถานะการจัดส่งไม่สำเร็จ" });
  }
});

// ดึงตัวเลือก Master สำหรับ Dropdown หน้าลงทะเบียน Shipper
router.get("/shipper/master-options", async (req, res) => {
  try {
    const pool = getPool(req);
    const { rows } = await pool.query(
      `SELECT option_id, option_group, option_code, option_label, extra_meta, sort_order
       FROM shipper_master_options
       WHERE is_active = TRUE
       ORDER BY option_group, sort_order ASC, option_id ASC`
    );

    const grouped = {
      LICENSE_TYPE: [],
      VEHICLE_TYPE: [],
      VEHICLE_BRAND: [],
      REG_TYPE: [],
    };

    rows.forEach((r) => {
      if (!grouped[r.option_group]) grouped[r.option_group] = [];
      grouped[r.option_group].push(r);
    });

    res.json({ success: true, options: rows, grouped });
  } catch (err) {
    console.error("GET /shipper/master-options error:", err);
    res.status(500).json({ success: false, message: "โหลดตัวเลือกไม่สำเร็จ" });
  }
});

router.get("/admin/shipper/monitor-overview", async (req, res) => {
  try {
    const pool = getPool(req);
    const { date_ymd, province, amphoe, vehicle_type, online_status, approval_status } = req.query;
    const targetYmd = date_ymd || getThaiTodayYMD();

    const [summaryRes, dailyRes, typeRes, locRes] = await Promise.all([
      pool.query(
        `SELECT
          COUNT(*)::int AS total_shippers,
          COUNT(*) FILTER (WHERE approval_status = 'ACTIVE')::int AS active_shippers,
          COUNT(*) FILTER (WHERE approval_status = 'PENDING_REVIEW')::int AS pending_review,
          COUNT(*) FILTER (WHERE approval_status = 'APPROVED_WAITING_PAYMENT')::int AS waiting_payment,
          COUNT(*) FILTER (WHERE approval_status = 'NEEDS_REVISION')::int AS needs_revision,
          COUNT(*) FILTER (WHERE approval_status IN ('SUSPENDED','BANNED'))::int AS suspended_banned,
          COUNT(*) FILTER (WHERE approval_status = 'ACTIVE' AND COALESCE((to_jsonb(shipper_profiles)->>'is_online')::boolean, FALSE) = TRUE)::int AS online_now,
          COUNT(*) FILTER (WHERE approval_status = 'ACTIVE' AND COALESCE((to_jsonb(shipper_profiles)->>'is_online')::boolean, FALSE) = FALSE)::int AS offline_now,
          COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Bangkok')::date = $1::date)::int AS registered_on_date
        FROM shipper_profiles`,
        [targetYmd]
      ),

      pool.query(`
        SELECT
          TO_CHAR((created_at AT TIME ZONE 'Asia/Bangkok')::date, 'YYYY-MM-DD') AS reg_date,
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE approval_status = 'ACTIVE')::int AS approved_count
        FROM shipper_profiles
        WHERE (created_at AT TIME ZONE 'Asia/Bangkok')::date >= ((NOW() AT TIME ZONE 'Asia/Bangkok')::date - INTERVAL '13 days')
        GROUP BY 1
        ORDER BY 1 DESC
      `),

      pool.query(`
        SELECT
          vehicle_type,
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE approval_status = 'ACTIVE')::int AS active_count,
          COUNT(*) FILTER (WHERE approval_status = 'ACTIVE' AND COALESCE((to_jsonb(shipper_profiles)->>'is_online')::boolean, FALSE) = TRUE)::int AS online_count,
          COUNT(*) FILTER (WHERE approval_status = 'ACTIVE' AND COALESCE((to_jsonb(shipper_profiles)->>'is_online')::boolean, FALSE) = FALSE)::int AS offline_count
        FROM shipper_profiles
        GROUP BY vehicle_type
        ORDER BY total_count DESC
      `),

      pool.query(`
        SELECT DISTINCT
          COALESCE(NULLIF(TRIM(COALESCE(license_plate_province, '')), ''), 'ไม่ระบุจังหวัด') AS province,
          COALESCE(NULLIF(TRIM(COALESCE(to_jsonb(shipper_profiles)->>'amphoe_name', '')), ''), '') AS amphoe
        FROM shipper_profiles
        ORDER BY province ASC, amphoe ASC
      `),
    ]);

    const conds = [];
    const params = [];

    if (date_ymd) {
      params.push(date_ymd);
      conds.push(`(sp.created_at AT TIME ZONE 'Asia/Bangkok')::date = $${params.length}::date`);
    }
    if (province) {
      params.push(province);
      conds.push(`TRIM(COALESCE(sp.license_plate_province, '')) = $${params.length}`);
    }
    if (amphoe) {
      params.push(amphoe);
      conds.push(`TRIM(COALESCE(to_jsonb(sp)->>'amphoe_name', '')) = $${params.length}`);
    }
    if (vehicle_type) {
      params.push(vehicle_type);
      conds.push(`sp.vehicle_type = $${params.length}`);
    }
    if (approval_status) {
      params.push(approval_status);
      conds.push(`sp.approval_status = $${params.length}`);
    }
    if (online_status === "ONLINE") {
      conds.push(`sp.approval_status = 'ACTIVE' AND COALESCE((to_jsonb(sp)->>'is_online')::boolean, FALSE) = TRUE`);
    } else if (online_status === "OFFLINE") {
      conds.push(`sp.approval_status = 'ACTIVE' AND COALESCE((to_jsonb(sp)->>'is_online')::boolean, FALSE) = FALSE`);
    }

    const whereSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

    const listRes = await pool.query(
      `SELECT
        sp.shipper_id,
        sp.shipper_code,
        sp.account_id,
        sp.full_name,
        sp.phone,
        sp.avatar_url,
        sp.vehicle_type,
        sp.service_category,
        sp.vehicle_brand,
        sp.vehicle_model,
        sp.license_plate,
        sp.license_plate_province,
        to_jsonb(sp)->>'amphoe_name' AS amphoe_name,
        sp.approval_status,
        COALESCE((to_jsonb(sp)->>'is_online')::boolean, FALSE) AS is_online,
        sp.rating_avg,
        sp.completed_jobs_count,
        COALESCE(
          NULLIF(to_jsonb(sp)->>'live_lat', '')::numeric,
          NULLIF(to_jsonb(sp)->>'base_lat', '')::numeric
        ) AS current_lat,
        COALESCE(
          NULLIF(to_jsonb(sp)->>'live_lng', '')::numeric,
          NULLIF(to_jsonb(sp)->>'base_lng', '')::numeric
        ) AS current_lng,
        to_jsonb(sp)->>'base_address' AS base_address,
        sp.created_at
      FROM shipper_profiles sp
      ${whereSql}
      ORDER BY COALESCE((to_jsonb(sp)->>'is_online')::boolean, FALSE) DESC, sp.created_at DESC
      LIMIT 300`,
      params
    );

    res.json({
      success: true,
      target_date: targetYmd,
      summary: summaryRes.rows[0],
      daily_stats: dailyRes.rows,
      by_vehicle_type: typeRes.rows,
      locations: locRes.rows,
      shippers: listRes.rows,
    });
  } catch (err) {
    console.error("GET /admin/shipper/monitor-overview error:", err);
    res.status(500).json({
      success: false,
      message: "โหลดข้อมูลมอนิเตอร์ไม่สำเร็จ",
      detail: err.message,
    });
  }
});
module.exports = router;