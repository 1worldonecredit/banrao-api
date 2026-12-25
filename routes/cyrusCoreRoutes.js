const express = require("express");
const crypto = require("crypto");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CHALLENGE_TTL_SECONDS = 90;
const SESSION_TTL_MINUTES = 10;
const LOCK_MINUTES = 15;
const MAX_WRONG_ATTEMPTS = 3;

const THAI_MONTH_ALIASES = [
  { code: "01", names: ["มกราคม", "มกรา", "ม.ค.", "มค", "january", "jan", "1", "01"] },
  { code: "02", names: ["กุมภาพันธ์", "กุมภา", "ก.พ.", "กพ", "february", "feb", "2", "02"] },
  { code: "03", names: ["มีนาคม", "มีนา", "มี.ค.", "มีค", "march", "mar", "3", "03"] },
  { code: "04", names: ["เมษายน", "เมษา", "เม.ย.", "เมย", "april", "apr", "4", "04"] },
  { code: "05", names: ["พฤษภาคม", "พฤษภา", "พ.ค.", "พค", "may", "5", "05"] },
  { code: "06", names: ["มิถุนายน", "มิถุนา", "มิ.ย.", "มิย", "june", "jun", "6", "06"] },
  { code: "07", names: ["กรกฎาคม", "กรกฎา", "ก.ค.", "กค", "july", "jul", "7", "07"] },
  { code: "08", names: ["สิงหาคม", "สิงหา", "ส.ค.", "สค", "august", "aug", "8", "08"] },
  { code: "09", names: ["กันยายน", "กันยา", "ก.ย.", "กย", "september", "sep", "9", "09"] },
  { code: "10", names: ["ตุลาคม", "ตุลา", "ต.ค.", "ตค", "october", "oct", "10"] },
  { code: "11", names: ["พฤศจิกายน", "พฤศจิกา", "พ.ย.", "พย", "november", "nov", "11"] },
  { code: "12", names: ["ธันวาคม", "ธันวา", "ธ.ค.", "ธค", "december", "dec", "12"] },
];

const SPOKEN_THAI_DIGITS = [
  ["ศูนย์", "0"],
  ["หนึ่ง", "1"],
  ["เอ็ด", "1"],
  ["สอง", "2"],
  ["สาม", "3"],
  ["สี่", "4"],
  ["ห้า", "5"],
  ["หก", "6"],
  ["เจ็ด", "7"],
  ["แปด", "8"],
  ["เก้า", "9"],
];

function isValidUuid(v) {
  return typeof v === "string" && UUID_REGEX.test(v.trim());
}

function hashAnswer(salt, canonicalValue) {
  return crypto
    .createHash("sha256")
    .update(`${salt}:${String(canonicalValue || "").trim()}`)
    .digest("hex");
}

function replaceThaiSpokenDigits(text) {
  let out = String(text || "");
  for (const [word, digit] of SPOKEN_THAI_DIGITS) {
    out = out.replace(new RegExp(word, "g"), digit);
  }
  return out;
}

// ปรับรูปแบบคำตอบจากเสียงพูดหรือการพิมพ์ให้เทียบได้แม่นยำตามประเภทคำถาม
function normalizeChallengeAnswer(challengeType, rawAnswer) {
  let text = String(rawAnswer || "").trim().toLowerCase();
  text = text.replace(/(ค่ะ|คะ|นะคะ|ครับ|นะครับ|จ้า|จ๊ะ|เอ่อ|อ่า)/g, "").trim();

  if (challengeType === "BIRTH_MONTH") {
    const cleaned = text.replace(/^(เดือน|เกิดเดือน)\s*/g, "").replace(/\s+/g, "");
    for (const m of THAI_MONTH_ALIASES) {
      if (m.names.some((alias) => cleaned === alias || cleaned.includes(alias))) {
        return m.code;
      }
    }
    const digitOnly = replaceThaiSpokenDigits(cleaned).replace(/\D/g, "");
    if (digitOnly) {
      const n = parseInt(digitOnly, 10);
      if (n >= 1 && n <= 12) return String(n).padStart(2, "0");
    }
    return cleaned;
  }

  if (challengeType === "CITIZEN_LAST4" || challengeType === "PHONE_LAST4") {
    const withDigits = replaceThaiSpokenDigits(text);
    const digits = withDigits.replace(/\D/g, "");
    return digits.length >= 4 ? digits.slice(-4) : digits;
  }

  if (challengeType === "HOUSE_NO") {
    let h = replaceThaiSpokenDigits(text);
    h = h.replace(/(บ้านเลขที่|เลขที่|บ้าน|หลังที่)/g, "");
    h = h.replace(/ทับ/g, "/");
    h = h.replace(/\s+/g, "");
    return h;
  }

  if (challengeType === "NICKNAME") {
    return text.replace(/^(ชื่อเล่น|ชื่อ|คุณ|พี่|น้อง|ลุง|ป้า)\s*/g, "").replace(/\s+/g, "");
  }

  return text.replace(/\s+/g, "");
}

// เตรียมตารางความปลอดภัยอัตโนมัติ (ป้องกันกรณีลืมรัน SQL)
let securitySchemaPromise = null;
function ensureCyrusSecurityTables(pgPool) {
  if (!securitySchemaPromise) {
    securitySchemaPromise = pgPool
      .query(`
        CREATE TABLE IF NOT EXISTS cyrus_security_challenges (
          challenge_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          account_id UUID NOT NULL,
          challenge_type VARCHAR(40) NOT NULL,
          question_speech TEXT NOT NULL,
          answer_salt VARCHAR(64) NOT NULL,
          answer_hash VARCHAR(128) NOT NULL,
          attempts INT NOT NULL DEFAULT 0,
          max_attempts INT NOT NULL DEFAULT 3,
          status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
          expires_at TIMESTAMPTZ NOT NULL,
          locked_until TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          verified_at TIMESTAMPTZ
        );
        CREATE TABLE IF NOT EXISTS cyrus_security_sessions (
          session_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          session_token VARCHAR(128) UNIQUE NOT NULL,
          account_id UUID NOT NULL,
          verified_method VARCHAR(40) NOT NULL DEFAULT 'DYNAMIC_CHALLENGE',
          trust_level INT NOT NULL DEFAULT 2,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS cyrus_action_intents (
          intent_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          idempotency_key VARCHAR(100) UNIQUE NOT NULL,
          account_id UUID NOT NULL,
          action_type VARCHAR(50) NOT NULL,
          risk_level INT NOT NULL DEFAULT 2,
          payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          summary_speech TEXT,
          status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
          expires_at TIMESTAMPTZ NOT NULL,
          executed_at TIMESTAMPTZ,
          result_json JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS cyrus_audit_logs (
          audit_id BIGSERIAL PRIMARY KEY,
          account_id UUID,
          actor_name VARCHAR(180),
          actor_role VARCHAR(80),
          village_id UUID,
          action_type VARCHAR(60) NOT NULL,
          sensitivity_level INT NOT NULL DEFAULT 1,
          target_type VARCHAR(40),
          target_id TEXT,
          target_label VARCHAR(200),
          verify_method VARCHAR(40),
          result VARCHAR(20) NOT NULL DEFAULT 'ALLOWED',
          reason TEXT,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          ip_address VARCHAR(64),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `)
      .catch((err) => {
        console.error("[ensureCyrusSecurityTables] warning:", err.message);
      });
  }
  return securitySchemaPromise;
}

// ดึงข้อมูลตัวตนและระดับสิทธิ์ผู้ถาม 4 ระดับจากตารางจริง
async function resolveCallerAuthority(pgPool, accountId) {
  if (!isValidUuid(accountId)) return null;

  const accRes = await pgPool.query(
    `SELECT ua.account_id, ua.profile_id, ua.username_phone, ua.village_id,
            ua.role, ua.tier_code, ua.is_active,
            up.citizen_id, up.first_name, up.last_name, up.nickname, up.house_no,
            TO_CHAR(up.dob, 'YYYY-MM-DD') AS dob_str,
            (SELECT TRUE FROM user_security_pins usp WHERE usp.account_id = ua.account_id LIMIT 1) AS has_pin
     FROM user_accounts ua
     LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
     WHERE ua.account_id = $1
     LIMIT 1`,
    [accountId]
  );

  if (accRes.rowCount === 0) return null;
  const u = accRes.rows[0];

  // ดึงตำแหน่งทั้งหมดที่ยังใช้งานอยู่ของบัญชีนี้
  const posRes = await pgPool.query(
    `SELECT upos.village_id, upos.role_template_code,
            COALESCE(NULLIF(TRIM(upos.custom_position_title), ''), sp.position_name) AS position_title
     FROM user_positions upos
     LEFT JOIN sys_positions sp ON sp.position_id = upos.position_id
     WHERE upos.account_id = $1
       AND COALESCE(upos.is_active, TRUE) = TRUE
     ORDER BY upos.id DESC`,
    [accountId]
  );
  const positions = (posRes.rows || [])
    .map((p) => String(p.position_title || "").trim())
    .filter(Boolean);

  // ดึงข้อมูลสำรองจาก household_members เผื่อบ้านเลขที่/วันเกิด/ชื่อเล่นอยู่ในตารางประชากร
  let hm = null;
  try {
    const hmRes = await pgPool.query(
      `SELECT m.citizen_id, m.nickname, TO_CHAR(m.date_of_birth, 'YYYY-MM-DD') AS dob_str, h.house_no
       FROM household_members m
       LEFT JOIN households h ON h.household_id = m.household_id
       WHERE m.account_id = $1
          OR ($2::text IS NOT NULL AND $2::text <> '' AND m.citizen_id = $2::text)
       ORDER BY COALESCE(m.status, 'ACTIVE') DESC
       LIMIT 1`,
      [accountId, u.citizen_id || null]
    );
    hm = hmRes.rows[0] || null;
  } catch {}

  const roleUpper = String(u.role || "").toUpperCase();
  const posJoined = positions.join(" ");

  const isAdmin = /ADMIN|SUPER|STAFF|HQ/.test(roleUpper);
  const isVillageLeader =
    isAdmin ||
    /HEADMAN|LEADER|VILLAGE_ADMIN|COMMITTEE/.test(roleUpper) ||
    /(ผู้ใหญ่บ้าน|ผู้ช่วยผู้ใหญ่บ้าน|กำนัน|ประธาน|คณะกรรมการหมู่บ้าน)/.test(posJoined);
  const isOsm = /OSM|HEALTH/.test(roleUpper) || /(อสม|สาธารณสุข)/.test(posJoined);

  // กำหนดระดับการเข้าถึงสูงสุด (1=สาธารณะ, 2=บริหารหมู่บ้าน, 3=สุขภาพ อสม., 4=เจ้าของบัญชี)
  let authorityGroup = "CITIZEN";
  if (isAdmin) authorityGroup = "ADMIN";
  else if (isVillageLeader) authorityGroup = "VILLAGE_LEADER";
  else if (isOsm) authorityGroup = "OSM";

  const shortName = String(u.nickname || u.first_name || "").trim();
  let displayCallName = shortName ? `คุณ${shortName}` : "ผู้ใช้งาน";
  if (/ผู้ใหญ่บ้าน/.test(posJoined) && !/ผู้ช่วย/.test(posJoined)) {
    displayCallName = `ผู้ใหญ่${shortName}`;
  } else if (/ผู้ช่วยผู้ใหญ่บ้าน/.test(posJoined)) {
    displayCallName = `ผู้ช่วย${shortName}`;
  } else if (/กำนัน/.test(posJoined)) {
    displayCallName = `กำนัน${shortName}`;
  } else if (isOsm) {
    displayCallName = `อสม.${shortName}`;
  }

  return {
    account_id: u.account_id,
    profile_id: u.profile_id,
    village_id: u.village_id || posRes.rows?.[0]?.village_id || null,
    full_name: `${u.first_name || ""} ${u.last_name || ""}`.trim() || shortName || "ผู้ใช้งาน",
    first_name: u.first_name || "",
    last_name: u.last_name || "",
    nickname: u.nickname || hm?.nickname || "",
    display_call_name: displayCallName,
    citizen_id: String(u.citizen_id || hm?.citizen_id || "").replace(/\D/g, ""),
    dob_str: u.dob_str || hm?.dob_str || "",
    house_no: String(u.house_no || hm?.house_no || "").trim(),
    phone: String(u.username_phone || "").replace(/\D/g, ""),
    role: u.role || "CITIZEN",
    positions,
    authority_group: authorityGroup,
    is_admin: isAdmin,
    is_village_leader: isVillageLeader,
    is_osm: isOsm,
    has_pin: Boolean(u.has_pin),
  };
}

// บันทึกประวัติการเข้าถึงแบบ Append-Only (ห้ามลบ)
async function writeCyrusAuditLog(pgPool, entry) {
  try {
    await ensureCyrusSecurityTables(pgPool);
    await pgPool.query(
      `INSERT INTO cyrus_audit_logs (
         account_id, actor_name, actor_role, village_id, action_type,
         sensitivity_level, target_type, target_id, target_label,
         verify_method, result, reason, metadata, ip_address
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        isValidUuid(entry.account_id) ? entry.account_id : null,
        entry.actor_name || null,
        entry.actor_role || null,
        isValidUuid(entry.village_id) ? entry.village_id : null,
        entry.action_type || "UNKNOWN",
        Number(entry.sensitivity_level || 1),
        entry.target_type || null,
        entry.target_id ? String(entry.target_id) : null,
        entry.target_label || null,
        entry.verify_method || null,
        entry.result || "ALLOWED",
        entry.reason || null,
        JSON.stringify(entry.metadata || {}),
        entry.ip_address || null,
      ]
    );
  } catch (err) {
    console.error("[writeCyrusAuditLog] warning:", err.message);
  }
}

// ตรวจสอบ Trust Session ว่ายังใช้งานได้อยู่หรือไม่ (สำหรับให้ปลั๊กอิน Citizen 360° / Wallet เรียกใช้)
async function verifyCyrusSession(pgPool, accountId, sessionToken, requiredTrustLevel = 2) {
  await ensureCyrusSecurityTables(pgPool);
  if (!isValidUuid(accountId) || !sessionToken) {
    return { valid: false, reason: "NO_SESSION" };
  }
  const res = await pgPool.query(
    `SELECT session_id, account_id, verified_method, trust_level, expires_at
     FROM cyrus_security_sessions
     WHERE session_token = $1
       AND account_id = $2
       AND is_active = TRUE
       AND expires_at > NOW()
     LIMIT 1`,
    [String(sessionToken).trim(), accountId]
  );
  if (res.rowCount === 0) {
    return { valid: false, reason: "EXPIRED_OR_INVALID" };
  }
  const sess = res.rows[0];
  if (Number(sess.trust_level || 1) < Number(requiredTrustLevel)) {
    return { valid: false, reason: "INSUFFICIENT_TRUST_LEVEL", session: sess };
  }

  await pgPool.query(
    `UPDATE cyrus_security_sessions SET last_used_at = NOW() WHERE session_id = $1`,
    [sess.session_id]
  );
  return { valid: true, session: sess };
}

// สร้างชุดคำถามสุ่มจากข้อมูลจริงของเจ้าของบัญชี (ไม่ซ้ำเดิม)
function buildAvailableChallenges(caller, excludeType = null) {
  const candidates = [];

  if (caller.dob_str && /^\d{4}-\d{2}-\d{2}$/.test(caller.dob_str)) {
    const monthCode = caller.dob_str.slice(5, 7);
    candidates.push({
      type: "BIRTH_MONTH",
      question: `เพื่อความปลอดภัยของข้อมูล รบกวน${caller.display_call_name}บอกเดือนเกิดของคุณให้ไซรัสยืนยันตัวตนหน่อยนะคะ`,
      canonicalAnswer: monthCode,
    });
  }

  if (caller.citizen_id && caller.citizen_id.length === 13) {
    candidates.push({
      type: "CITIZEN_LAST4",
      question: `เพื่อความปลอดภัยของข้อมูล รบกวน${caller.display_call_name}บอกเลขท้าย 4 หลักของบัตรประชาชนของคุณหน่อยนะคะ`,
      canonicalAnswer: caller.citizen_id.slice(-4),
    });
  }

  if (caller.house_no) {
    candidates.push({
      type: "HOUSE_NO",
      question: `เพื่อความปลอดภัยของข้อมูล รบกวน${caller.display_call_name}บอกบ้านเลขที่ตามทะเบียนของคุณหน่อยนะคะ`,
      canonicalAnswer: normalizeChallengeAnswer("HOUSE_NO", caller.house_no),
    });
  }

  if (caller.phone && caller.phone.length >= 4) {
    candidates.push({
      type: "PHONE_LAST4",
      question: `เพื่อความปลอดภัยของข้อมูล รบกวน${caller.display_call_name}บอกเลขท้าย 4 ตัวของเบอร์โทรศัพท์ที่ใช้สมัครระบบหน่อยนะคะ`,
      canonicalAnswer: caller.phone.slice(-4),
    });
  }

  if (caller.nickname && caller.nickname.length >= 2) {
    candidates.push({
      type: "NICKNAME",
      question: `เพื่อความปลอดภัยของข้อมูล ชื่อเล่นที่ลงทะเบียนไว้ในระบบของ${caller.display_call_name}คือชื่ออะไรคะ`,
      canonicalAnswer: normalizeChallengeAnswer("NICKNAME", caller.nickname),
    });
  }

  if (candidates.length > 1 && excludeType) {
    const filtered = candidates.filter((c) => c.type !== excludeType);
    if (filtered.length > 0) return filtered;
  }
  return candidates;
}

function createCyrusCoreRoutes(pgPool) {
  const router = express.Router();
  router.use(express.json({ limit: "5mb" }));

  ensureCyrusSecurityTables(pgPool);

  // ==========================================
  // 0. ตรวจสุขภาพระบบเกราะความปลอดภัยไซรัส (เปิดเช็กในเบราว์เซอร์ได้ทันที)
  // ==========================================
  router.get("/cyrus/security/health", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const check = await pgPool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM cyrus_security_challenges) AS challenges_count,
          (SELECT COUNT(*)::int FROM cyrus_security_sessions WHERE is_active = TRUE AND expires_at > NOW()) AS active_sessions,
          (SELECT COUNT(*)::int FROM cyrus_action_intents) AS intents_count,
          (SELECT COUNT(*)::int FROM cyrus_audit_logs) AS audit_logs_count
      `);
      res.json({
        success: true,
        message: "เกราะความปลอดภัยไซรัส (Cyrus Security Core) พร้อมใช้งานแล้วค่ะ!",
        tables_status: check.rows[0],
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 1. ตรวจสอบสถานะสิทธิ์และ Trust Session ปัจจุบันของผู้ใช้
  // ==========================================
  router.get("/cyrus/security/status", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, session_token } = req.query;
      if (!isValidUuid(account_id)) {
        return res.status(400).json({ success: false, message: "account_id ไม่ถูกต้อง" });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) {
        return res.status(404).json({ success: false, message: "ไม่พบบัญชีผู้ใช้งาน" });
      }

      const lockRes = await pgPool.query(
        `SELECT MAX(locked_until) AS locked_until
         FROM cyrus_security_challenges
         WHERE account_id = $1 AND locked_until > NOW()`,
        [account_id]
      );
      const lockedUntil = lockRes.rows[0]?.locked_until || null;

      const sessCheck = session_token
        ? await verifyCyrusSession(pgPool, account_id, session_token, 2)
        : { valid: false };

      res.json({
        success: true,
        data: {
          account_id: caller.account_id,
          display_call_name: caller.display_call_name,
          full_name: caller.full_name,
          authority_group: caller.authority_group,
          positions: caller.positions,
          has_pin: caller.has_pin,
          is_locked: Boolean(lockedUntil),
          locked_until: lockedUntil,
          session_verified: Boolean(sessCheck.valid),
          session_expires_at: sessCheck.session?.expires_at || null,
          trust_level: sessCheck.session?.trust_level || 1,
        },
      });
    } catch (err) {
      console.error("[cyrus/security/status] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 2. สร้างคำถามสุ่มยืนยันตัวตนจากข้อมูลจริง (Dynamic Challenge)
  // ==========================================
  router.post("/cyrus/security/challenge", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, purpose = "CITIZEN_360_ACCESS" } = req.body || {};
      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";

      if (!isValidUuid(account_id)) {
        return res.status(400).json({
          success: false,
          reply_speech: "ไม่พบรหัสบัญชีผู้ใช้งานค่ะ กรุณาเข้าสู่ระบบใหม่อีกครั้งนะคะ",
        });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) {
        return res.status(404).json({
          success: false,
          reply_speech: "ไม่พบข้อมูลบัญชีนี้ในระบบค่ะ",
        });
      }

      // เช็กว่าบัญชีนี้ติดล็อกชั่วคราวจากการตอบผิด 3 ครั้งหรือไม่
      const lockRes = await pgPool.query(
        `SELECT MAX(locked_until) AS locked_until
         FROM cyrus_security_challenges
         WHERE account_id = $1 AND locked_until > NOW()`,
        [account_id]
      );
      if (lockRes.rows[0]?.locked_until) {
        const remainMin = Math.max(
          1,
          Math.ceil((new Date(lockRes.rows[0].locked_until).getTime() - Date.now()) / 60000)
        );
        await writeCyrusAuditLog(pgPool, {
          account_id,
          actor_name: caller.full_name,
          actor_role: caller.authority_group,
          village_id: caller.village_id,
          action_type: "SECURITY_CHALLENGE_REQUEST",
          sensitivity_level: 2,
          result: "LOCKED",
          reason: `Account locked for ${remainMin} more minutes`,
          ip_address: String(ip).slice(0, 64),
        });
        return res.status(429).json({
          success: false,
          is_locked: true,
          locked_until: lockRes.rows[0].locked_until,
          reply_speech: `ขออภัยค่ะ บัญชีนี้ตอบคำถามยืนยันตัวตนผิดครบ 3 ครั้ง ระบบล็อกความปลอดภัยชั่วคราว รบกวนรออีกประมาณ ${remainMin} นาทีแล้วลองใหม่นะคะ`,
        });
      }

      // ดูคำถามล่าสุดเพื่อไม่สุ่มซ้ำข้อเดิมติดกัน
      const lastRes = await pgPool.query(
        `SELECT challenge_type FROM cyrus_security_challenges
         WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [account_id]
      );
      const lastType = lastRes.rows[0]?.challenge_type || null;

      const available = buildAvailableChallenges(caller, lastType);
      if (available.length === 0) {
        return res.status(400).json({
          success: false,
          reply_speech:
            "บัญชีนี้ยังไม่มีข้อมูลพื้นฐานสำหรับสุ่มถามยืนยันตัวตนค่ะ กรุณากรอกข้อมูลโปรไฟล์หรือใช้รหัส PIN แทนนะคะ",
        });
      }

      const picked = available[crypto.randomInt(0, available.length)];
      const salt = crypto.randomBytes(16).toString("hex");
      const answerHash = hashAnswer(salt, picked.canonicalAnswer);

      // ยกเลิกคำถามเก่าที่ค้างอยู่ก่อนสร้างใบใหม่
      await pgPool.query(
        `UPDATE cyrus_security_challenges
         SET status = 'EXPIRED'
         WHERE account_id = $1 AND status = 'PENDING'`,
        [account_id]
      );

      const ins = await pgPool.query(
        `INSERT INTO cyrus_security_challenges (
           account_id, challenge_type, question_speech, answer_salt, answer_hash,
           attempts, max_attempts, status, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5, 0, $6, 'PENDING', NOW() + ($7 || ' seconds')::interval
         ) RETURNING challenge_id, challenge_type, question_speech, expires_at`,
        [
          account_id,
          picked.type,
          picked.question,
          salt,
          answerHash,
          MAX_WRONG_ATTEMPTS,
          String(CHALLENGE_TTL_SECONDS),
        ]
      );

      await writeCyrusAuditLog(pgPool, {
        account_id,
        actor_name: caller.full_name,
        actor_role: caller.authority_group,
        village_id: caller.village_id,
        action_type: "SECURITY_CHALLENGE_ISSUED",
        sensitivity_level: 2,
        target_type: "PURPOSE",
        target_label: purpose,
        verify_method: picked.type,
        result: "ALLOWED",
        ip_address: String(ip).slice(0, 64),
      });

      const row = ins.rows[0];
      res.json({
        success: true,
        data: {
          challenge_id: row.challenge_id,
          challenge_type: row.challenge_type,
          question_speech: row.question_speech,
          expires_at: row.expires_at,
          expires_in_sec: CHALLENGE_TTL_SECONDS,
        },
        reply_speech: row.question_speech,
      });
    } catch (err) {
      console.error("[cyrus/security/challenge] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 3. ตรวจคำตอบคำถามสุ่ม -> ออก Trust Session 10 นาที หรือ ล็อก 15 นาทีถ้าผิดครบ 3 ครั้ง
  // ==========================================
  router.post("/cyrus/security/verify", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, challenge_id, answer } = req.body || {};
      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";

      if (!isValidUuid(account_id) || !isValidUuid(challenge_id)) {
        return res.status(400).json({
          success: false,
          reply_speech: "ข้อมูลคำถามยืนยันตัวตนไม่ครบถ้วนค่ะ",
        });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      const chRes = await pgPool.query(
        `SELECT * FROM cyrus_security_challenges
         WHERE challenge_id = $1 AND account_id = $2
         LIMIT 1`,
        [challenge_id, account_id]
      );
      if (chRes.rowCount === 0) {
        return res.status(404).json({
          success: false,
          reply_speech: "ไม่พบคำถามยืนยันตัวตนชุดนี้ค่ะ รบกวนขอคำถามใหม่นะคะ",
        });
      }

      const ch = chRes.rows[0];
      if (ch.status !== "PENDING") {
        return res.status(400).json({
          success: false,
          reply_speech: "คำถามยืนยันตัวตนชุดนี้ถูกใช้งานหรือหมดอายุแล้วค่ะ รบกวนขอคำถามใหม่นะคะ",
        });
      }

      if (new Date(ch.expires_at).getTime() < Date.now()) {
        await pgPool.query(
          `UPDATE cyrus_security_challenges SET status = 'EXPIRED' WHERE challenge_id = $1`,
          [challenge_id]
        );
        return res.status(400).json({
          success: false,
          expired: true,
          reply_speech: "คำถามยืนยันตัวตนหมดเวลาแล้วค่ะ เดี๋ยวไซรัสสุ่มคำถามใหม่ให้นะคะ",
        });
      }

      const normalizedInput = normalizeChallengeAnswer(ch.challenge_type, answer);
      const candidateHash = hashAnswer(ch.answer_salt, normalizedInput);
      const isMatch =
        candidateHash.length === ch.answer_hash.length &&
        crypto.timingSafeEqual(Buffer.from(candidateHash), Buffer.from(ch.answer_hash));

      if (!isMatch) {
        const nextAttempts = Number(ch.attempts || 0) + 1;
        const remaining = Math.max(0, Number(ch.max_attempts || MAX_WRONG_ATTEMPTS) - nextAttempts);

        if (remaining <= 0) {
          await pgPool.query(
            `UPDATE cyrus_security_challenges
             SET attempts = $1, status = 'LOCKED', locked_until = NOW() + ($2 || ' minutes')::interval
             WHERE challenge_id = $3`,
            [nextAttempts, String(LOCK_MINUTES), challenge_id]
          );
          await writeCyrusAuditLog(pgPool, {
            account_id,
            actor_name: caller?.full_name,
            actor_role: caller?.authority_group,
            village_id: caller?.village_id,
            action_type: "SECURITY_VERIFY_FAILED_LOCKED",
            sensitivity_level: 2,
            verify_method: ch.challenge_type,
            result: "LOCKED",
            reason: `Wrong answer 3 times -> locked ${LOCK_MINUTES} minutes`,
            ip_address: String(ip).slice(0, 64),
          });
          return res.status(429).json({
            success: false,
            is_locked: true,
            remaining_attempts: 0,
            reply_speech: `คำตอบยังไม่ถูกต้องและครบ 3 ครั้งแล้วค่ะ เพื่อความปลอดภัยของข้อมูลประชาชน ไซรัสขอล็อกสิทธิ์ชั่วคราว ${LOCK_MINUTES} นาทีนะคะ`,
          });
        }

        await pgPool.query(
          `UPDATE cyrus_security_challenges SET attempts = $1 WHERE challenge_id = $2`,
          [nextAttempts, challenge_id]
        );
        await writeCyrusAuditLog(pgPool, {
          account_id,
          actor_name: caller?.full_name,
          actor_role: caller?.authority_group,
          village_id: caller?.village_id,
          action_type: "SECURITY_VERIFY_FAILED",
          sensitivity_level: 2,
          verify_method: ch.challenge_type,
          result: "DENIED",
          reason: `Wrong answer (attempt ${nextAttempts}/${MAX_WRONG_ATTEMPTS})`,
          ip_address: String(ip).slice(0, 64),
        });
        return res.status(401).json({
          success: false,
          remaining_attempts: remaining,
          reply_speech: `คำตอบยังไม่ตรงกับข้อมูลในระบบค่ะ ลองตอบใหม่อีกครั้งนะคะ (เหลือโอกาสอีก ${remaining} ครั้งค่ะ)`,
        });
      }

      // ตอบถูกต้อง! -> อัปเดตคำถาม + สร้าง Trust Session 10 นาที
      await pgPool.query(
        `UPDATE cyrus_security_challenges
         SET status = 'VERIFIED', verified_at = NOW()
         WHERE challenge_id = $1`,
        [challenge_id]
      );

      const sessionToken = crypto.randomBytes(32).toString("hex");
      const sessRes = await pgPool.query(
        `INSERT INTO cyrus_security_sessions (
           session_token, account_id, verified_method, trust_level, is_active, expires_at
         ) VALUES (
           $1, $2, 'DYNAMIC_CHALLENGE', 2, TRUE, NOW() + ($3 || ' minutes')::interval
         ) RETURNING session_token, trust_level, expires_at`,
        [sessionToken, account_id, String(SESSION_TTL_MINUTES)]
      );

      await writeCyrusAuditLog(pgPool, {
        account_id,
        actor_name: caller?.full_name,
        actor_role: caller?.authority_group,
        village_id: caller?.village_id,
        action_type: "SECURITY_VERIFY_SUCCESS",
        sensitivity_level: 2,
        verify_method: ch.challenge_type,
        result: "ALLOWED",
        reason: `Granted ${SESSION_TTL_MINUTES}-minute trust session`,
        ip_address: String(ip).slice(0, 64),
      });

      const session = sessRes.rows[0];
      res.json({
        success: true,
        data: {
          session_token: session.session_token,
          trust_level: session.trust_level,
          expires_at: session.expires_at,
          ttl_minutes: SESSION_TTL_MINUTES,
        },
        reply_speech: `ยืนยันตัวตนเรียบร้อยแล้วค่ะ ไซรัสเปิดสิทธิ์ให้ใช้งานข้อมูลสำคัญต่อเนื่อง ${SESSION_TTL_MINUTES} นาทีนะคะ`,
      });
    } catch (err) {
      console.error("[cyrus/security/verify] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 4. ปิดสิทธิ์ Trust Session ทันทีเมื่อผู้ใช้กดล็อก/ออกจากระบบ
  // ==========================================
  router.post("/cyrus/security/logout-session", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, session_token } = req.body || {};
      if (isValidUuid(account_id) && session_token) {
        await pgPool.query(
          `UPDATE cyrus_security_sessions
           SET is_active = FALSE
           WHERE account_id = $1 AND session_token = $2`,
          [account_id, String(session_token).trim()]
        );
      }
      res.json({ success: true, message: "ล็อกสิทธิ์ความปลอดภัยเรียบร้อยแล้วค่ะ" });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 5. ดูประวัติสมุดตรวจทาน (Audit Logs) ล่าสุดของบัญชี/หมู่บ้าน
  // ==========================================
  router.get("/cyrus/security/audit-logs", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, limit = 30 } = req.query;
      if (!isValidUuid(account_id)) {
        return res.status(400).json({ success: false, message: "กรุณาระบุ account_id ที่ถูกต้อง" });
      }
      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, message: "ไม่พบบัญชี" });

      const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
      let logsRes;
      if (caller.is_admin) {
        logsRes = await pgPool.query(
          `SELECT * FROM cyrus_audit_logs ORDER BY created_at DESC LIMIT $1`,
          [safeLimit]
        );
      } else if (caller.is_village_leader && caller.village_id) {
        logsRes = await pgPool.query(
          `SELECT * FROM cyrus_audit_logs
           WHERE village_id = $1 OR account_id = $2
           ORDER BY created_at DESC LIMIT $3`,
          [caller.village_id, account_id, safeLimit]
        );
      } else {
        logsRes = await pgPool.query(
          `SELECT * FROM cyrus_audit_logs
           WHERE account_id = $1
           ORDER BY created_at DESC LIMIT $2`,
          [account_id, safeLimit]
        );
      }

      res.json({ success: true, data: logsRes.rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  return router;
}

// ส่งออกฟังก์ชันกลางไว้ให้ปลั๊กอิน Citizen 360° (วันที่ 3) และ Voice Wallet (วันที่ 5) เรียกใช้ซ้ำได้ทันที
createCyrusCoreRoutes.ensureCyrusSecurityTables = ensureCyrusSecurityTables;
createCyrusCoreRoutes.resolveCallerAuthority = resolveCallerAuthority;
createCyrusCoreRoutes.verifyCyrusSession = verifyCyrusSession;
createCyrusCoreRoutes.writeCyrusAuditLog = writeCyrusAuditLog;

module.exports = createCyrusCoreRoutes;
