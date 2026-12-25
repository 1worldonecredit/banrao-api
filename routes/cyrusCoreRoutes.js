const express = require("express");
const crypto = require("crypto");
const https = require("https");
const {
  ensureCommerceVoiceSchema,
  searchShopsWithDetails,
  createCyrusVoiceOrder,
} = require("./cyrusCommerceTool");

const GEMINI_HOST = "generativelanguage.googleapis.com";
const PREFERRED_MODELS = [
  process.env.GEMINI_MODEL || "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
];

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
  ["ศูนย์", "0"], ["หนึ่ง", "1"], ["เอ็ด", "1"], ["สอง", "2"], ["สาม", "3"],
  ["สี่", "4"], ["ห้า", "5"], ["หก", "6"], ["เจ็ด", "7"], ["แปด", "8"], ["เก้า", "9"],
];

function isValidUuid(v) {
  return typeof v === "string" && UUID_REGEX.test(v.trim());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashAnswer(salt, canonicalValue) {
  return crypto.createHash("sha256").update(`${salt}:${String(canonicalValue || "").trim()}`).digest("hex");
}

function hashScryptPin(pin, salt) {
  return crypto.scryptSync(String(pin), String(salt), 64).toString("hex");
}

// ฟังก์ชันจัดชื่อเรียกแบบไม่ซ้ำคำนำหน้า (แก้บั๊ก "ผู้ใหญ่ผู้ใหญ่ เกตุ" -> "ผู้ใหญ่เกตุ")
function formatCleanCallName(posJoined, rawName) {
  const cleanName = String(rawName || "")
    .replace(/^(ผู้ใหญ่บ้าน|ผู้ใหญ่|ผู้ช่วยผู้ใหญ่บ้าน|ผู้ช่วย|กำนัน|อสม\.?|คุณ)\s*/g, "")
    .trim();
  const baseName = cleanName || String(rawName || "").trim();
  if (!baseName) return "ผู้ใช้งาน";
  if (/ผู้ใหญ่บ้าน/.test(posJoined) && !/ผู้ช่วย/.test(posJoined)) return `ผู้ใหญ่${baseName}`;
  if (/ผู้ช่วยผู้ใหญ่บ้าน/.test(posJoined)) return `ผู้ช่วย${baseName}`;
  if (/กำนัน/.test(posJoined)) return `กำนัน${baseName}`;
  if (/อสม/.test(posJoined)) return `อสม.${baseName}`;
  return `คุณ${baseName}`;
}

function replaceThaiSpokenDigits(text) {
  let out = String(text || "");
  for (const [word, digit] of SPOKEN_THAI_DIGITS) {
    out = out.replace(new RegExp(word, "g"), digit);
  }
  return out;
}

function normalizeChallengeAnswer(challengeType, rawAnswer) {
  let text = String(rawAnswer || "").trim().toLowerCase();
  text = text.replace(/(ค่ะ|คะ|นะคะ|ครับ|นะครับ|จ้า|จ๊ะ|เอ่อ|อ่า)/g, "").trim();

  if (challengeType === "BIRTH_MONTH") {
    const cleaned = text.replace(/^(เดือน|เกิดเดือน)\s*/g, "").replace(/\s+/g, "");
    for (const m of THAI_MONTH_ALIASES) {
      if (m.names.some((alias) => cleaned === alias || cleaned.includes(alias))) return m.code;
    }
    const digitOnly = replaceThaiSpokenDigits(cleaned).replace(/\D/g, "");
    if (digitOnly) {
      const n = parseInt(digitOnly, 10);
      if (n >= 1 && n <= 12) return String(n).padStart(2, "0");
    }
    return cleaned;
  }
  if (challengeType === "CITIZEN_LAST4" || challengeType === "PHONE_LAST4") {
    const digits = replaceThaiSpokenDigits(text).replace(/\D/g, "");
    return digits.length >= 4 ? digits.slice(-4) : digits;
  }
  if (challengeType === "HOUSE_NO") {
    return replaceThaiSpokenDigits(text)
      .replace(/(บ้านเลขที่|เลขที่|บ้าน|หลังที่)/g, "")
      .replace(/ทับ/g, "/")
      .replace(/\s+/g, "");
  }
  if (challengeType === "NICKNAME") {
    return text.replace(/^(ชื่อเล่น|ชื่อ|คุณ|พี่|น้อง|ลุง|ป้า)\s*/g, "").replace(/\s+/g, "");
  }
  return text.replace(/\s+/g, "");
}

function httpsJsonRequest(method, path, bodyObj = null, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const options = {
      hostname: GEMINI_HOST,
      port: 443,
      path,
      method,
      headers: {
        "Content-Type": "application/json",
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    };
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
        resolve({ status: res.statusCode || 0, data: parsed });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("Gemini API timeout")));
    req.on("error", (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

function extractJsonObject(rawText) {
  if (!rawText) throw new Error("AI ไม่ได้ส่งข้อความตอบกลับ");
  let cleaned = String(rawText).trim();
  cleaned = cleaned.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1) cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  return JSON.parse(cleaned);
}

async function callGeminiJSON({ apiKey, systemInstruction, parts }) {
  const cleanKey = String(apiKey || "").trim();
  const modelsToTry = [...new Set(PREFERRED_MODELS.filter(Boolean))];
  let lastError = null;

  for (const model of modelsToTry) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const requestBody = {
          contents: [{ role: "user", parts }],
          generationConfig: {
            temperature: 0.25,
            maxOutputTokens: 2048,
            responseMimeType: "application/json",
          },
        };
        if (systemInstruction) {
          requestBody.systemInstruction = { parts: [{ text: systemInstruction }] };
        }
        const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
        const res = await httpsJsonRequest("POST", path, requestBody, 45000);
        if (res.status !== 200) {
          const msg = res.data?.error?.message || `Gemini HTTP ${res.status}`;
          lastError = new Error(`[${res.status}] ${msg}`);
          if (res.status === 401 || res.status === 403) throw lastError;
          if (res.status === 503 && attempt === 1) { await sleep(1500); continue; }
          break;
        }
        const text = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (!text) { lastError = new Error("คำตอบจาก Gemini ว่างเปล่า"); break; }
        return extractJsonObject(text);
      } catch (err) {
        lastError = err;
        if (/\[401\]|\[403\]/.test(err.message)) throw err;
        break;
      }
    }
  }
  throw lastError || new Error("ไม่สามารถเชื่อมต่อ Gemini API ได้");
}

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
      .catch((err) => console.error("[ensureCyrusSecurityTables] warning:", err.message));
  }
  return securitySchemaPromise;
}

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
     WHERE ua.account_id = $1 LIMIT 1`,
    [accountId]
  );
  if (accRes.rowCount === 0) return null;
  const u = accRes.rows[0];

  const posRes = await pgPool.query(
    `SELECT upos.village_id,
            COALESCE(NULLIF(TRIM(upos.custom_position_title), ''), sp.position_name) AS position_title
     FROM user_positions upos
     LEFT JOIN sys_positions sp ON sp.position_id = upos.position_id
     WHERE upos.account_id = $1 AND COALESCE(upos.is_active, TRUE) = TRUE
     ORDER BY upos.id DESC`,
    [accountId]
  );
  const positions = (posRes.rows || []).map((p) => String(p.position_title || "").trim()).filter(Boolean);

  let hm = null;
  try {
    const hmRes = await pgPool.query(
      `SELECT m.citizen_id, m.nickname, TO_CHAR(m.date_of_birth, 'YYYY-MM-DD') AS dob_str, h.house_no
       FROM household_members m
       LEFT JOIN households h ON h.household_id = m.household_id
       WHERE m.account_id = $1 OR ($2::text IS NOT NULL AND $2::text <> '' AND m.citizen_id = $2::text)
       ORDER BY COALESCE(m.status, 'ACTIVE') DESC LIMIT 1`,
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

  let authorityGroup = "CITIZEN";
  if (isAdmin) authorityGroup = "ADMIN";
  else if (isVillageLeader) authorityGroup = "VILLAGE_LEADER";
  else if (isOsm) authorityGroup = "OSM";

  const shortName = String(u.nickname || u.first_name || "").trim();
  const displayCallName = formatCleanCallName(posJoined, shortName);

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

async function verifyAccountSecurityPin(pgPool, accountId, inputPin) {
  const cleanPin = String(inputPin || "").trim();
  if (!/^\d{6}$/.test(cleanPin)) {
    return { ok: false, code: "INVALID_FORMAT", message: "กรุณากดรหัส PIN ตัวเลข 6 หลักค่ะ" };
  }
  const res = await pgPool.query(`SELECT * FROM user_security_pins WHERE account_id = $1 LIMIT 1`, [accountId]);
  if (res.rows.length === 0) {
    return {
      ok: false,
      code: "NO_PIN",
      message: "บัญชีนี้ยังไม่ได้ตั้งรหัส PIN 6 หลักค่ะ สามารถกด 'สุ่มถามแทน' เพื่อยืนยันตัวตนได้เลยนะคะ",
    };
  }
  const row = res.rows[0];
  if (row.locked_until && new Date(row.locked_until) > new Date()) {
    const remainMin = Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - Date.now()) / 60000));
    return { ok: false, code: "LOCKED", message: `รหัส PIN ถูกล็อกชั่วคราว กรุณารออีกประมาณ ${remainMin} นาทีนะคะ` };
  }
  let isMatch = false;
  if (row.pin_salt && String(row.pin_salt).trim() !== "") {
    isMatch = safeEqualString(hashScryptPin(cleanPin, row.pin_salt), row.pin_hash);
  } else {
    isMatch = safeEqualString(cleanPin, row.pin_hash);
  }
  if (!isMatch) {
    const nextFail = Number(row.failed_attempts || 0) + 1;
    const isNowLocked = nextFail >= 5;
    const lockSql = isNowLocked ? `, locked_until = NOW() + INTERVAL '15 minutes'` : "";
    await pgPool.query(
      `UPDATE user_security_pins SET failed_attempts = $1 ${lockSql}, updated_at = NOW() WHERE account_id = $2`,
      [nextFail, accountId]
    );
    return {
      ok: false,
      code: isNowLocked ? "LOCKED" : "WRONG_PIN",
      remaining_attempts: Math.max(0, 5 - nextFail),
      message: isNowLocked
        ? "รหัส PIN ไม่ถูกต้องครบ 5 ครั้งแล้วค่ะ ระบบล็อกชั่วคราว 15 นาทีนะคะ"
        : `รหัส PIN ไม่ถูกต้องค่ะ (ผิดครั้งที่ ${nextFail} จาก 5 ครั้ง)`,
    };
  }
  if (Number(row.failed_attempts || 0) > 0 || row.locked_until) {
    await pgPool.query(`UPDATE user_security_pins SET failed_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE account_id = $1`, [accountId]);
  }
  return { ok: true };
}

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
        entry.actor_name || null, entry.actor_role || null,
        isValidUuid(entry.village_id) ? entry.village_id : null,
        entry.action_type || "UNKNOWN", Number(entry.sensitivity_level || 1),
        entry.target_type || null, entry.target_id ? String(entry.target_id) : null,
        entry.target_label || null, entry.verify_method || null,
        entry.result || "ALLOWED", entry.reason || null,
        JSON.stringify(entry.metadata || {}), entry.ip_address || null,
      ]
    );
  } catch (err) {
    console.error("[writeCyrusAuditLog] warning:", err.message);
  }
}

async function verifyCyrusSession(pgPool, accountId, sessionToken, requiredTrustLevel = 2) {
  await ensureCyrusSecurityTables(pgPool);
  if (!isValidUuid(accountId) || !sessionToken) return { valid: false, reason: "NO_SESSION" };
  const res = await pgPool.query(
    `SELECT session_id, account_id, verified_method, trust_level, expires_at
     FROM cyrus_security_sessions
     WHERE session_token = $1 AND account_id = $2 AND is_active = TRUE AND expires_at > NOW()
     LIMIT 1`,
    [String(sessionToken).trim(), accountId]
  );
  if (res.rowCount === 0) return { valid: false, reason: "EXPIRED_OR_INVALID" };
  const sess = res.rows[0];
  if (Number(sess.trust_level || 1) < Number(requiredTrustLevel)) {
    return { valid: false, reason: "INSUFFICIENT_TRUST_LEVEL", session: sess };
  }
  await pgPool.query(`UPDATE cyrus_security_sessions SET last_used_at = NOW() WHERE session_id = $1`, [sess.session_id]);
  return { valid: true, session: sess };
}

function buildAvailableChallenges(caller, excludeType = null) {
  const candidates = [];
  if (caller.dob_str && /^\d{4}-\d{2}-\d{2}$/.test(caller.dob_str)) {
    candidates.push({
      type: "BIRTH_MONTH",
      question: `เพื่อความปลอดภัยของข้อมูล รบกวน${caller.display_call_name}บอกเดือนเกิดของคุณให้ไซรัสยืนยันตัวตนหน่อยนะคะ`,
      canonicalAnswer: caller.dob_str.slice(5, 7),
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
  ensureCommerceVoiceSchema(pgPool);

  // 0. ตรวจสุขภาพ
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
      res.json({ success: true, message: "เกราะความปลอดภัยไซรัสพร้อมใช้งานค่ะ!", tables_status: check.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 1. สถานะสิทธิ์ปัจจุบัน
  router.get("/cyrus/security/status", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, session_token } = req.query;
      if (!isValidUuid(account_id)) return res.status(400).json({ success: false, message: "account_id ไม่ถูกต้อง" });
      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, message: "ไม่พบบัญชี" });

      const lockRes = await pgPool.query(
        `SELECT MAX(locked_until) AS locked_until FROM cyrus_security_challenges WHERE account_id = $1 AND locked_until > NOW()`,
        [account_id]
      );
      const sessCheck = session_token ? await verifyCyrusSession(pgPool, account_id, session_token, 2) : { valid: false };

      res.json({
        success: true,
        data: {
          account_id: caller.account_id,
          display_call_name: caller.display_call_name,
          full_name: caller.full_name,
          authority_group: caller.authority_group,
          positions: caller.positions,
          has_pin: caller.has_pin,
          is_locked: Boolean(lockRes.rows[0]?.locked_until),
          locked_until: lockRes.rows[0]?.locked_until || null,
          session_verified: Boolean(sessCheck.valid),
          session_expires_at: sessCheck.session?.expires_at || null,
          trust_level: sessCheck.session?.trust_level || 1,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 2. ยืนยัน PIN 6 หลัก (เงียบ)
  router.post("/cyrus/security/verify-pin", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, pin, purpose = "GLOBAL_CYRUS_ACCESS" } = req.body || {};
      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";
      if (!isValidUuid(account_id)) return res.status(400).json({ success: false, reply_speech: "ไม่พบรหัสบัญชีค่ะ" });
      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, reply_speech: "ไม่พบบัญชีนี้ค่ะ" });

      const pinCheck = await verifyAccountSecurityPin(pgPool, account_id, pin);
      if (!pinCheck.ok) {
        await writeCyrusAuditLog(pgPool, {
          account_id, actor_name: caller.full_name, actor_role: caller.authority_group,
          village_id: caller.village_id, action_type: "PIN_VERIFY_FAILED", sensitivity_level: 3,
          target_type: "PURPOSE", target_label: purpose, verify_method: "PIN",
          result: pinCheck.code === "LOCKED" ? "LOCKED" : "DENIED", reason: pinCheck.message,
          ip_address: String(ip).slice(0, 64),
        });
        return res.status(pinCheck.code === "LOCKED" ? 429 : 401).json({
          success: false, code: pinCheck.code, reply_speech: pinCheck.message,
        });
      }

      const sessionToken = crypto.randomBytes(32).toString("hex");
      const sessRes = await pgPool.query(
        `INSERT INTO cyrus_security_sessions (session_token, account_id, verified_method, trust_level, is_active, expires_at)
         VALUES ($1, $2, 'PIN', 3, TRUE, NOW() + ($3 || ' minutes')::interval)
         RETURNING session_token, trust_level, expires_at`,
        [sessionToken, account_id, String(SESSION_TTL_MINUTES)]
      );
      await writeCyrusAuditLog(pgPool, {
        account_id, actor_name: caller.full_name, actor_role: caller.authority_group,
        village_id: caller.village_id, action_type: "PIN_VERIFY_SUCCESS", sensitivity_level: 3,
        target_type: "PURPOSE", target_label: purpose, verify_method: "PIN", result: "ALLOWED",
        ip_address: String(ip).slice(0, 64),
      });

      const s = sessRes.rows[0];
      res.json({
        success: true,
        data: { session_token: s.session_token, trust_level: s.trust_level, verified_method: "PIN", expires_at: s.expires_at },
        reply_speech: `ยืนยันรหัส PIN เรียบร้อยแล้วค่ะ ${caller.display_call_name}ใช้งานข้อมูลระดับความปลอดภัยสูงต่อเนื่องได้ ${SESSION_TTL_MINUTES} นาทีนะคะ`,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 3. สุ่มถามข้อมูลจริง
  router.post("/cyrus/security/challenge", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, purpose = "CYRUS_ACCESS" } = req.body || {};
      if (!isValidUuid(account_id)) return res.status(400).json({ success: false, reply_speech: "ไม่พบรหัสบัญชีค่ะ" });
      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, reply_speech: "ไม่พบบัญชีค่ะ" });

      const lockRes = await pgPool.query(
        `SELECT MAX(locked_until) AS locked_until FROM cyrus_security_challenges WHERE account_id = $1 AND locked_until > NOW()`,
        [account_id]
      );
      if (lockRes.rows[0]?.locked_until) {
        const remainMin = Math.max(1, Math.ceil((new Date(lockRes.rows[0].locked_until).getTime() - Date.now()) / 60000));
        return res.status(429).json({
          success: false, is_locked: true,
          reply_speech: `ขออภัยค่ะ บัญชีนี้ตอบผิดครบ 3 ครั้ง ล็อกชั่วคราว รออีกประมาณ ${remainMin} นาทีนะคะ`,
        });
      }

      const lastRes = await pgPool.query(
        `SELECT challenge_type FROM cyrus_security_challenges WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [account_id]
      );
      const available = buildAvailableChallenges(caller, lastRes.rows[0]?.challenge_type || null);
      if (available.length === 0) {
        return res.status(400).json({ success: false, reply_speech: "กรุณากดยืนยันด้วยรหัส PIN 6 หลักแทนนะคะ" });
      }

      const picked = available[crypto.randomInt(0, available.length)];
      const salt = crypto.randomBytes(16).toString("hex");
      const answerHash = hashAnswer(salt, picked.canonicalAnswer);
      await pgPool.query(`UPDATE cyrus_security_challenges SET status = 'EXPIRED' WHERE account_id = $1 AND status = 'PENDING'`, [account_id]);
      const ins = await pgPool.query(
        `INSERT INTO cyrus_security_challenges (account_id, challenge_type, question_speech, answer_salt, answer_hash, attempts, max_attempts, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, 0, $6, 'PENDING', NOW() + ($7 || ' seconds')::interval)
         RETURNING challenge_id, challenge_type, question_speech, expires_at`,
        [account_id, picked.type, picked.question, salt, answerHash, MAX_WRONG_ATTEMPTS, String(CHALLENGE_TTL_SECONDS)]
      );
      const row = ins.rows[0];
      res.json({ success: true, data: row, reply_speech: row.question_speech });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 4. ปิดสิทธิ์ Trust Session
  router.post("/cyrus/security/logout-session", async (req, res) => {
    try {
      const { account_id, session_token } = req.body || {};
      if (isValidUuid(account_id) && session_token) {
        await pgPool.query(`UPDATE cyrus_security_sessions SET is_active = FALSE WHERE account_id = $1 AND session_token = $2`, [account_id, String(session_token).trim()]);
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 5. สมองกลางสนทนา "ไซรัส Zero-UI" — ค้นหาร้านจริง, เล่าสตอรี่/เมนู/โต๊ะ/รีวิว/ระยะทาง + โชว์ภาพ + สั่งซื้อ/จองโต๊ะ/นำทางด้วยเสียง!
  router.post("/cyrus/chat", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const {
        account_id,
        session_token = "",
        page_path = "/",
        user_message = "",
        messages = [],
        pending_challenge_id = null,
        user_gps = null,
        commerce_state = {},
      } = req.body || {};

      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";
      if (!isValidUuid(account_id)) {
        return res.status(400).json({ success: false, reply_speech: "กรุณาเข้าสู่ระบบก่อนคุยกับไซรัสนะคะ" });
      }
      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, reply_speech: "ไม่พบข้อมูลบัญชีนี้ในระบบค่ะ" });

      const cleanMsg = String(user_message || "").trim();

      // 5.1 ตรวจคำตอบคำถามสุ่มผ่านเสียง
      if (pending_challenge_id && isValidUuid(pending_challenge_id)) {
        const chRes = await pgPool.query(
          `SELECT * FROM cyrus_security_challenges WHERE challenge_id = $1 AND account_id = $2 AND status = 'PENDING' LIMIT 1`,
          [pending_challenge_id, account_id]
        );
        if (chRes.rowCount > 0) {
          const ch = chRes.rows[0];
          if (new Date(ch.expires_at).getTime() >= Date.now()) {
            const normalizedInput = normalizeChallengeAnswer(ch.challenge_type, cleanMsg);
            const candidateHash = hashAnswer(ch.answer_salt, normalizedInput);
            if (safeEqualString(candidateHash, ch.answer_hash)) {
              await pgPool.query(`UPDATE cyrus_security_challenges SET status = 'VERIFIED', verified_at = NOW() WHERE challenge_id = $1`, [pending_challenge_id]);
              const newToken = crypto.randomBytes(32).toString("hex");
              const sessRes = await pgPool.query(
                `INSERT INTO cyrus_security_sessions (session_token, account_id, verified_method, trust_level, is_active, expires_at)
                 VALUES ($1, $2, 'DYNAMIC_CHALLENGE', 2, TRUE, NOW() + ($3 || ' minutes')::interval)
                 RETURNING session_token, trust_level, expires_at`,
                [newToken, account_id, String(SESSION_TTL_MINUTES)]
              );
              const s = sessRes.rows[0];
              return res.json({
                success: true,
                reply_speech: `ยืนยันตัวตนเรียบร้อยแล้วค่ะ ${caller.display_call_name}ใช้งานข้อมูลต่อเนื่องได้ ${SESSION_TTL_MINUTES} นาทีนะคะ ต้องการให้ไซรัสช่วยดูแลอะไรต่อดีคะ?`,
                challenge_cleared: true,
                session_update: { session_token: s.session_token, trust_level: s.trust_level, verified_method: "DYNAMIC_CHALLENGE", expires_at: s.expires_at },
              });
            } else {
              const nextAttempts = Number(ch.attempts || 0) + 1;
              const remaining = Math.max(0, Number(ch.max_attempts || MAX_WRONG_ATTEMPTS) - nextAttempts);
              if (remaining <= 0) {
                await pgPool.query(
                  `UPDATE cyrus_security_challenges SET attempts = $1, status = 'LOCKED', locked_until = NOW() + ($2 || ' minutes')::interval WHERE challenge_id = $3`,
                  [nextAttempts, String(LOCK_MINUTES), pending_challenge_id]
                );
                return res.json({
                  success: true, challenge_cleared: true, is_locked: true,
                  reply_speech: `คำตอบยังไม่ถูกต้องครบ 3 ครั้งแล้วค่ะ ไซรัสขอล็อกสิทธิ์ความปลอดภัยชั่วคราว ${LOCK_MINUTES} นาทีนะคะ`,
                });
              }
              await pgPool.query(`UPDATE cyrus_security_challenges SET attempts = $1 WHERE challenge_id = $2`, [nextAttempts, pending_challenge_id]);
              return res.json({
                success: true, keep_challenge: true,
                reply_speech: `คำตอบยังไม่ตรงค่ะ ลองตอบอีกครั้ง หรือกดปุ่มใส่ PIN เงียบๆ แทนได้นะคะ (เหลือโอกาสอีก ${remaining} ครั้งค่ะ)`,
              });
            }
          }
        }
      }

      const sessCheck = session_token ? await verifyCyrusSession(pgPool, account_id, session_token, 2) : { valid: false };

      // 5.2 เช็กคำสั่งที่ต้องใช้เกราะความปลอดภัย (ข้อมูลลับส่วนบุคคล/โอนเงิน)
      const isSensitivePersonal =
        /(โอนเงิน|ยอดเงินในกระเป๋า|ดูข้อมูลลูกบ้าน|ประชากรคนไหน|สมัครแพ็กเกจ|เปิดบัญชี|ประวัติสุขภาพ|อสม)/i.test(cleanMsg);
      if (isSensitivePersonal && !sessCheck.valid) {
        const needsPin = /(โอนเงิน|ยอดเงิน)/i.test(cleanMsg);
        return res.json({
          success: true,
          require_verification: true,
          preferred_method: needsPin && caller.has_pin ? "PIN" : "CHALLENGE_OR_PIN",
          reply_speech: needsPin
            ? `คำสั่งนี้เกี่ยวข้องกับการเงินค่ะ รบกวน${caller.display_call_name}กดรหัส PIN 6 หลักแบบเงียบๆ บนหน้าจอก่อนนะคะ`
            : `ข้อมูลนี้เป็นข้อมูลส่วนบุคคลในระบบหมู่บ้านค่ะ รบกวน${caller.display_call_name}ยืนยันตัวตนก่อนนะคะ เลือกกด PIN เงียบๆ หรือให้ไซรัสสุ่มถามข้อมูลจริงก็ได้ค่ะ`,
        });
      }

      const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
      if (!apiKey) return res.status(500).json({ success: false, reply_speech: "ระบบยังไม่ได้ตั้งค่า GEMINI_API_KEY ค่ะ" });

      // 5.3 ดึงข้อมูลร้านค้าจริงในชุมชน + เมนู + ระยะทางจาก GPS สดทุกครั้ง เพื่อให้ไซรัสตอบได้แม่นและโชว์ภาพได้ทันที!
      const liveShops = await searchShopsWithDetails(pgPool, {
        keyword: cleanMsg,
        userLat: user_gps?.lat ?? null,
        userLng: user_gps?.lng ?? null,
        limit: 8,
      });

      const currentCart = Array.isArray(commerce_state?.cart) ? commerce_state.cart : [];
      const activeShopId = commerce_state?.active_shop_id || null;
      const activeShop = liveShops.find((s) => s.shop_id === activeShopId) || null;

      // ย่อข้อมูลส่งให้ Gemini (แต่เก็บ URL รูปภาพจริงไว้ฝั่ง Server เพื่อประกอบ Visual Stage 100% แม่นยำ)
      const shopsSummaryForAI = liveShops.map((s) => ({
        shop_id: s.shop_id,
        shop_name: s.shop_name,
        shop_type_name: s.shop_type_name,
        story: s.story,
        distance_km: s.distance_km,
        operating_hours: s.operating_hours_text,
        has_dine_in: s.has_dine_in,
        has_delivery: s.has_delivery,
        total_tables: s.total_tables,
        available_tables: s.available_tables,
        rating_avg: s.rating_avg,
        review_count: s.review_count,
        recent_reviews: s.recent_reviews.map((r) => `${r.rating}ดาว: ${r.comment || ""}`),
        active_queue_count: s.active_queue_count,
        estimated_wait_minutes: s.estimated_wait_minutes,
        phone: s.phone,
        menu_items: s.menu_items.map((m) => ({
          item_id: m.item_id,
          item_name: m.item_name,
          price: m.price,
          description: m.description,
        })),
      }));

      const recentHistory = (Array.isArray(messages) ? messages : [])
        .slice(-10)
        .map((m) => `${m.role === "user" ? "ผู้ใช้" : "ไซรัส"}: ${m.text}`)
        .join("\n");

      const systemInstruction = `
คุณคือ "ไซรัส" (Cyrus) ผู้ช่วย AI หญิงยุค Zero-UI / แว่นตา VR ของชุมชน "บ้านเรา (Banrao)"
บุคลิกและกติกาภาษา:
- เป็นผู้หญิง แทนตัวเองว่า "ไซรัส" เสมอ (ห้ามใช้ "ผม" หรือ "ครับ" เด็ดขาด!)
- ใช้คำลงท้ายสุภาพผู้หญิงถูกหลัก: บอกเล่า "ค่ะ", คำถาม "คะ", อ่อนโยน "นะคะ" (ห้ามเขียน "นะค่ะ")
- เรียกผู้ใช้ว่า "${caller.display_call_name}" พูดคุยมีชีวิตชีวา ชวนซื้อ ชวนคุย กระชับเหมือนเพื่อนรู้ใจ

กติกาการแนะนำร้านค้า / อาหาร / สินค้า (Zero-UI Visual Concierge):
1. ห้ามตอบไล่ให้ผู้ใช้ไปกดดูเอง! ให้ใช้ข้อมูลร้านจริงในรายการ shopsSummaryForAI ด้านล่างพูดแนะนำเลยทันที พร้อมสั่งแสดงภาพบนจอผ่าน "visual_mode"!
2. เมื่อผู้ใช้ถามหาร้าน (เช่น "ค้นหาร้านอาหาร", "มีร้านกาแฟไหม", "อยากกินส้มตำ", "ซื้อผักสด"):
   - ตั้ง visual_mode = "SHOP_LIST" และใส่ shop_ids ที่แนะนำลงใน visual_shop_ids
   - พูดแนะนำร้านที่ใกล้ที่สุด 2–3 ร้าน บอก **ชื่อร้าน, ประเภทร้าน, ระยะทางกี่ กม., จุดเด่น/สตอรี่สั้นๆ, รีวิว/คิวรอ, บริการนั่งทาน/จัดส่ง** แล้วถามต่อว่าอยากดูเมนูร้านไหน หรือให้นำทางไปร้านไหนดีคะ
3. เมื่อผู้ใช้เจาะจงถามถึงร้านใดร้านหนึ่ง (เช่น "แนะนำร้านสเต็กยายมัทหน่อย", "ร้านส้มตำมีอะไรขายบ้าง"):
   - ตั้ง visual_mode = "SHOP_DETAIL" และ focus_shop_id = shop_id ของร้านนั้น
   - เล่าให้ครบตรงประเภทร้าน: **ความเป็นมา/สตอรี่ของร้าน, รายการอาหาร/สินค้าและราคา, รีวิวจากลูกค้า, คิวรอตอนนี้, จำนวนโต๊ะและโต๊ะว่าง (กรณีร้านอาหารที่มีข้อมูลโต๊ะ), บริการส่งหรือรับเอง, ระยะทางกี่ กม.** แล้วถามว่าอยากใส่เมนูไหนลงตะกร้า จองโต๊ะ หรือให้นำทางไปร้านเลยไหมคะ
4. เมื่อผู้ใช้สั่ง "ใส่ตะกร้า" หรือ "เอา... 2 จาน" หรือ "เพิ่ม..." หรือ "ลบ...ออกจากตะกร้า":
   - ตั้ง visual_mode = "CART_CHECKOUT", focus_shop_id = shop_id ของร้านนั้น และส่ง cart_updates เป็นรายการสินค้าล่าสุดในตะกร้า [{ item_id, item_name, price, quantity }]
   - ทวนรายการในตะกร้าและยอดรวม แล้วถามว่าจะเพิ่มอะไรอีก หรือให้คิดเงินเลยดีคะ
5. เมื่อผู้ใช้สั่ง "คิดเงิน / สั่งเลย / จ่ายเงิน / จองโต๊ะ":
   - ถามรายละเอียดการรับสินค้าให้ครบก่อนบันทึกจริง:
     * **มารับเอง (PICKUP):** มารับวันไหน เวลากี่โมง และใครเป็นคนมารับ
     * **จัดส่ง (DELIVERY):** เช็กว่าร้านมีบริการส่ง (has_delivery) หรือไม่ และขอจุดส่ง/ที่อยู่
     * **ทานที่ร้าน / จองโต๊ะ (DINE_IN):** มากันกี่คน (party_size) และมากี่โมง
   - เมื่อผู้ใช้แจ้งครบและยืนยันสั่ง/จองแล้ว ("ใช่ / สั่งเลย / ยืนยัน / จองเลย") ให้ตั้ง action_to_execute = "CONFIRM_VOICE_ORDER" พร้อมกรอก order_payload ให้ครบ!
6. หากผู้ใช้สั่ง "นำทางไปร้าน..." ให้ตั้ง action_to_execute = "OPEN_MAP" และ focus_shop_id ของร้านนั้น
7. หากผู้ใช้สั่ง "โทรหาร้าน..." ให้ตั้ง action_to_execute = "CALL_SHOP" และ focus_shop_id ของร้านนั้น

ตอบกลับเป็น JSON เท่านั้น:
{
  "reply_speech": "คำพูดภาษาไทยแบบผู้หญิงที่อบอุ่น น่าฟัง ชวนใช้งาน",
  "action_to_execute": "NONE" | "CONFIRM_VOICE_ORDER" | "OPEN_MAP" | "CALL_SHOP",
  "visual_mode": "NONE" | "SHOP_LIST" | "SHOP_DETAIL" | "CART_CHECKOUT",
  "visual_shop_ids": [],
  "focus_shop_id": null,
  "cart_updates": null,
  "order_payload": {
    "shop_id": null,
    "fulfillment_type": "PICKUP",
    "party_size": null,
    "scheduled_time_text": "",
    "receiver_name": "",
    "delivery_address": "",
    "payment_method": "PAY_AT_SHOP",
    "note": ""
  },
  "navigate_to": null
}
`;

      const userPrompt = `
ผู้ใช้งาน: ${caller.display_call_name} (กำลังเปิดหน้า: ${page_path})
พิกัด GPS ผู้ใช้: ${user_gps?.lat ? `${user_gps.lat}, ${user_gps.lng}` : "ยังไม่มีพิกัด"}
ร้านที่กำลังดูอยู่ขณะนี้: ${activeShop ? `${activeShop.shop_name} (${activeShop.shop_id})` : "ยังไม่ได้เจาะจงร้าน"}
ตะกร้าสินค้าปัจจุบัน: ${JSON.stringify(currentCart)}

ข้อมูลร้านค้าและเมนูจริงในระบบบ้านเราขณะนี้ (${shopsSummaryForAI.length} ร้าน):
${JSON.stringify(shopsSummaryForAI)}

ประวัติการสนทนาล่าสุด:
${recentHistory || "(เริ่มบทสนทนาใหม่)"}

คำพูดล่าสุดของ${caller.display_call_name}:
"${cleanMsg}"
`;

      const ai = await callGeminiJSON({ apiKey, systemInstruction, parts: [{ text: userPrompt }] });

      let replySpeech = ai.reply_speech || "ขออภัยค่ะ ไซรัสได้ยินไม่ค่อยชัด รบกวนพูดอีกครั้งนะคะ";
      const action = String(ai.action_to_execute || "NONE").toUpperCase();
      const visualMode = String(ai.visual_mode || "NONE").toUpperCase();
      const focusShopId = ai.focus_shop_id || activeShopId || null;
      const focusedShop = liveShops.find((s) => s.shop_id === focusShopId) || null;

      // อัปเดตตะกร้าสินค้า (แนบรูปสินค้าจริงจากฐานข้อมูลให้ครบทุกชิ้น!)
      let nextCart = currentCart;
      if (Array.isArray(ai.cart_updates)) {
        const allItems = liveShops.flatMap((s) =>
          s.menu_items.map((m) => ({ ...m, shop_id: s.shop_id, shop_name: s.shop_name }))
        );
        nextCart = ai.cart_updates
          .map((c) => {
            const matchedItem =
              allItems.find((m) => m.item_id === c.item_id) ||
              allItems.find((m) => m.item_name.toLowerCase() === String(c.item_name || "").toLowerCase());
            return {
              item_id: matchedItem?.item_id || c.item_id || null,
              shop_id: matchedItem?.shop_id || focusShopId,
              item_name: matchedItem?.item_name || c.item_name,
              price: Number(matchedItem?.price ?? c.price ?? 0),
              quantity: Math.max(1, parseInt(c.quantity || 1, 10)),
              image_url: matchedItem?.image_url || "",
            };
          })
          .filter((x) => x.item_name);
      }

      // ประกอบ Visual Stage (ข้อมูลภาพสำหรับโหมด Zero-UI / VR)
      let visualStage = null;
      let deviceAction = null;

      if (action === "CONFIRM_VOICE_ORDER") {
        const ord = ai.order_payload || {};
        const targetShop = liveShops.find((s) => s.shop_id === (ord.shop_id || focusShopId)) || focusedShop;
        if (targetShop) {
          const savedOrder = await createCyrusVoiceOrder(pgPool, {
            shop_id: targetShop.shop_id,
            shop_name: targetShop.shop_name,
            buyer_account_id: account_id,
            buyer_name: caller.full_name,
            fulfillment_type: ord.fulfillment_type || "PICKUP",
            items: nextCart,
            party_size: ord.party_size || null,
            scheduled_time_text: ord.scheduled_time_text || "",
            receiver_name: ord.receiver_name || caller.full_name,
            delivery_address: ord.delivery_address || "",
            delivery_lat: user_gps?.lat ?? null,
            delivery_lng: user_gps?.lng ?? null,
            payment_method: ord.payment_method || "PAY_AT_SHOP",
            note: ord.note || "",
          });
          nextCart = [];
          visualStage = {
            mode: "BOOKING_CONFIRMED",
            title: "ยืนยันรายการเรียบร้อยแล้วค่ะ!",
            order: savedOrder,
            shop: targetShop,
          };
          const fulfillLabel =
            savedOrder.fulfillment_type === "DINE_IN"
              ? `จองโต๊ะทานที่ร้านสำหรับ ${savedOrder.party_size || "-"} ท่าน`
              : savedOrder.fulfillment_type === "DELIVERY"
              ? "จัดส่งถึงที่อยู่ของคุณ"
              : "มารับเองที่ร้าน";
          replySpeech = `ไซรัสยืนยันรายการให้เรียบร้อยแล้วค่ะ หมายเลขอ้างอิง ${savedOrder.order_ref} ที่ร้าน${targetShop.shop_name} แบบ${fulfillLabel} ${savedOrder.scheduled_time_text ? `เวลา ${savedOrder.scheduled_time_text}` : ""} ยอดรวม ${Number(savedOrder.subtotal_amount || 0).toLocaleString()} บาทค่ะ ต้องการให้ไซรัสเปิดแผนที่นำทางไปร้านให้เลยไหมคะ?`;
        }
      } else if (action === "OPEN_MAP" && focusedShop?.map_url) {
        deviceAction = { type: "OPEN_URL", url: focusedShop.map_url, label: `นำทางไป ${focusedShop.shop_name}` };
        visualStage = { mode: "SHOP_DETAIL", shop: focusedShop };
      } else if (action === "CALL_SHOP" && focusedShop?.phone) {
        deviceAction = { type: "CALL_PHONE", phone: focusedShop.phone, label: `โทรหา ${focusedShop.shop_name}` };
        visualStage = { mode: "SHOP_DETAIL", shop: focusedShop };
      } else if (visualMode === "CART_CHECKOUT") {
        const subtotal = nextCart.reduce((s, it) => s + Number(it.price || 0) * Number(it.quantity || 1), 0);
        visualStage = {
          mode: "CART_CHECKOUT",
          shop: focusedShop,
          cart: nextCart,
          subtotal,
        };
      } else if (visualMode === "SHOP_DETAIL" && focusedShop) {
        visualStage = { mode: "SHOP_DETAIL", shop: focusedShop };
      } else if (visualMode === "SHOP_LIST" || (/(ร้าน|อาหาร|กาแฟ|กิน|ซื้อ|ใกล้ฉัน)/i.test(cleanMsg) && liveShops.length > 0)) {
        const pickedIds = Array.isArray(ai.visual_shop_ids) && ai.visual_shop_ids.length > 0 ? ai.visual_shop_ids : null;
        const shopsToShow = pickedIds
          ? liveShops.filter((s) => pickedIds.includes(s.shop_id))
          : liveShops.slice(0, 6);
        visualStage = {
          mode: "SHOP_LIST",
          shops: shopsToShow.length > 0 ? shopsToShow : liveShops.slice(0, 6),
        };
      }

      res.json({
        success: true,
        reply_speech: replySpeech,
        visual_stage: visualStage,
        commerce_state: {
          active_shop_id: focusedShop?.shop_id || focusShopId || null,
          cart: nextCart,
        },
        device_action: deviceAction,
        navigate_to: ai.navigate_to || null,
      });
    } catch (err) {
      console.error("[cyrus/chat] error:", err);
      res.status(500).json({
        success: false,
        reply_speech: "ขออภัยค่ะ ไซรัสเชื่อมต่อระบบไม่สำเร็จชั่วคราว ลองพูดใหม่อีกครั้งนะคะ",
      });
    }
  });

  return router;
}

createCyrusCoreRoutes.ensureCyrusSecurityTables = ensureCyrusSecurityTables;
createCyrusCoreRoutes.resolveCallerAuthority = resolveCallerAuthority;
createCyrusCoreRoutes.verifyAccountSecurityPin = verifyAccountSecurityPin;
createCyrusCoreRoutes.verifyCyrusSession = verifyCyrusSession;
createCyrusCoreRoutes.writeCyrusAuditLog = writeCyrusAuditLog;
createCyrusCoreRoutes.callGeminiJSON = callGeminiJSON;

module.exports = createCyrusCoreRoutes;
