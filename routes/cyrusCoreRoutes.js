const express = require("express");
const crypto = require("crypto");
const https = require("https");
const {
  ensureCommerceVoiceSchema,
  searchShopsWithDetails,
  countOnlineRidersNear,
  evaluateDeliveryFeasibility,
  buildDeductionSummary,
  createCyrusVoiceOrder,
} = require("./cyrusCommerceTool");
const { handleGuestCyrusChat } = require("./cyrusGuestSalesEngine");


const GEMINI_HOST = "generativelanguage.googleapis.com";
// ใช้โมเดลที่ตอบเร็วและมีอยู่จริงเป็นลำดับแรก (แก้ปัญหาหน่วงจากการวนชื่อรุ่นผิด)
const PREFERRED_MODELS = [
  process.env.GEMINI_MODEL || "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-flash-latest",
];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// อนุญาตเฉพาะเส้นทางจริงของแอป (ป้องกันหน้าจอขาว 100%)
const ALLOWED_NAVIGATE_PATHS = new Set([
  "/",
  "/shop",
  "/manage-population",
  "/wallet",
  "/banrao-wallet",
  "/water-billing",
  "/my-water-bills",
  "/my-shop",
  "/merchant-studio",
]);

const CHALLENGE_TTL_SECONDS = 90;
const SESSION_TTL_MINUTES = 10;
const LOCK_MINUTES = 15;
const MAX_WRONG_ATTEMPTS = 3;

// แคชข้อมูลสิทธิ์ผู้เรียก 60 วินาที ลดการยิงฐานข้อมูลซ้ำทุกครั้งที่พูด
const callerCache = new Map();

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
  return crypto
    .createHash("sha256")
    .update(String(salt || "") + ":" + String(canonicalValue || "").trim())
    .digest("hex");
}

function hashScryptPin(pin, salt) {
  return crypto.scryptSync(String(pin), String(salt), 64).toString("hex");
}

function formatCleanCallName(posJoined, rawName) {
  const cleanName = String(rawName || "")
    .replace(/^(ผู้ใหญ่บ้าน|ผู้ใหญ่|ผู้ช่วยผู้ใหญ่บ้าน|ผู้ช่วย|กำนัน|อสม\.?|คุณ)\s*/g, "")
    .trim();
  const baseName = cleanName || String(rawName || "").trim();
  if (!baseName) return "ผู้ใช้งาน";
  if (/ผู้ใหญ่บ้าน/.test(posJoined) && !/ผู้ช่วย/.test(posJoined)) return "ผู้ใหญ่" + baseName;
  if (/ผู้ช่วยผู้ใหญ่บ้าน/.test(posJoined)) return "ผู้ช่วย" + baseName;
  if (/กำนัน/.test(posJoined)) return "กำนัน" + baseName;
  if (/อสม/.test(posJoined)) return "อสม." + baseName;
  return "คุณ" + baseName;
}

function sanitizeThaiSpeech(text) {
  let t = String(text || "").trim();
  if (!t) return "";
  let emotionTag = "";
  const m = t.match(/^\[(whisper|happy|shout|sad|story|elderly|normal)\]\s*/i);
  if (m) {
    emotionTag = `[${m[1].toLowerCase()}] `;
    t = t.slice(m[0].length);
  }
  t = t
    .replace(/\[(whisper|happy|shout|sad|story|elderly|normal)\]/gi, " ")
    .replace(/\*\*/g, "")
    .replace(/[`*_•]/g, " ")
    .replace(/\/\s*[A-Za-z0-9\s'-]{2,}/g, "")
    .replace(/฿\s*([0-9,]+(?:\.[0-9]+)?)/g, "$1 บาท")
    .replace(/#\s*(\d+)/g, "ที่ $1")
    .replace(/~\s*/g, "ประมาณ ")
    .replace(/(\d+)\s*%/g, "$1 เปอร์เซ็นต์")
    .replace(/กม\./g, "กิโลเมตร")
    .replace(/(\d+)\s*น\./g, "$1 นาที")
    .replace(/\bGPS\b/gi, "จีพีเอส")
    .replace(/\bAI\b/gi, "เอไอ")
    .replace(/\bZero-UI\b/gi, "")
    .replace(/\bBanrao\b/gi, "บ้านเรา")
    .replace(/[()\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${emotionTag}${t}`.trim();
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

function httpsJsonRequest(method, path, bodyObj = null, timeoutMs = 25000) {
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
  if (!rawText) return {};
  let cleaned = String(rawText).trim();
  cleaned = cleaned
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return {};
  }
  cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}


async function callGeminiJSON({ apiKey, systemInstruction, parts }) {
  const cleanKey = String(apiKey || "").trim();
  const modelsToTry = [...new Set(PREFERRED_MODELS.filter(Boolean))];
  let lastError = null;

  for (const model of modelsToTry) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
          const generationConfig = {
          temperature: 0.55,
          maxOutputTokens: 1200,
          responseMimeType: "application/json",
        };

        // ปิดโหมดคิดนานใน Gemini 2.5 Flash เพื่อให้ตอบกลับใน 1-2 วินาที
        if (/2\.5-flash/.test(model) && !/lite/.test(model)) {
          generationConfig.thinkingConfig = { thinkingBudget: 0 };
        }
        const requestBody = {
          contents: [{ role: "user", parts }],
          generationConfig,
        };
        if (systemInstruction) {
          requestBody.systemInstruction = { parts: [{ text: systemInstruction }] };
        }
        const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
        const res = await httpsJsonRequest("POST", path, requestBody, 25000);
        if (res.status !== 200) {
          const msg = res.data?.error?.message || `Gemini HTTP ${res.status}`;
          lastError = new Error(`[${res.status}] ${msg}`);
          if (res.status === 401 || res.status === 403) throw lastError;
          if (res.status === 503 && attempt === 1) { await sleep(1000); continue; }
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
  const cached = callerCache.get(accountId);
  if (cached && Date.now() < cached.expiresAt) return cached.data;

  const [accRes, posRes] = await Promise.all([
    pgPool.query(
      `SELECT ua.account_id, ua.profile_id, ua.username_phone, ua.village_id,
              ua.role, ua.tier_code, ua.is_active,
              up.citizen_id, up.first_name, up.last_name, up.nickname, up.house_no,
              TO_CHAR(up.dob, 'YYYY-MM-DD') AS dob_str,
              (SELECT TRUE FROM user_security_pins usp WHERE usp.account_id = ua.account_id LIMIT 1) AS has_pin
       FROM user_accounts ua
       LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
       WHERE ua.account_id = $1 LIMIT 1`,
      [accountId]
    ),
    pgPool.query(
      `SELECT upos.village_id,
              COALESCE(NULLIF(TRIM(upos.custom_position_title), ''), sp.position_name) AS position_title
       FROM user_positions upos
       LEFT JOIN sys_positions sp ON sp.position_id = upos.position_id
       WHERE upos.account_id = $1 AND COALESCE(upos.is_active, TRUE) = TRUE
       ORDER BY upos.id DESC`,
      [accountId]
    ),
  ]);

  if (accRes.rowCount === 0) return null;
  const u = accRes.rows[0];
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

  const data = {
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

  callerCache.set(accountId, { data, expiresAt: Date.now() + 60000 });
  return data;
}

async function verifyAccountSecurityPin(pgPool, accountId, inputPin) {
  const cleanPin = String(inputPin || "").trim();
  if (!/^\d{6}$/.test(cleanPin)) {
    return { ok: false, code: "INVALID_FORMAT", message: "กรุณากดรหัสพินตัวเลข 6 หลักค่ะ" };
  }
  const res = await pgPool.query(`SELECT * FROM user_security_pins WHERE account_id = $1 LIMIT 1`, [accountId]);
  if (res.rows.length === 0) {
    return {
      ok: false,
      code: "NO_PIN",
      message: "บัญชีนี้ยังไม่ได้ตั้งรหัสพิน 6 หลักค่ะ สามารถกดสุ่มถามแทนเพื่อยืนยันตัวตนได้เลยนะคะ",
    };
  }
  const row = res.rows[0];
  if (row.locked_until && new Date(row.locked_until) > new Date()) {
    const remainMin = Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - Date.now()) / 60000));
    return { ok: false, code: "LOCKED", message: `รหัสพินถูกล็อกชั่วคราว กรุณารออีกประมาณ ${remainMin} นาทีนะคะ` };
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
        ? "รหัสพินไม่ถูกต้องครบ 5 ครั้งแล้วค่ะ ระบบล็อกชั่วคราว 15 นาทีนะคะ"
        : `รหัสพินไม่ถูกต้องค่ะ ผิดครั้งที่ ${nextFail} จาก 5 ครั้ง`,
    };
  }
  if (Number(row.failed_attempts || 0) > 0 || row.locked_until) {
    await pgPool.query(
      `UPDATE user_security_pins SET failed_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE account_id = $1`,
      [accountId]
    );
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
  pgPool.query(`UPDATE cyrus_security_sessions SET last_used_at = NOW() WHERE session_id = $1`, [sess.session_id]).catch(() => {});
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

    // ค้นหารหัสคลิป YouTube (videoId) เพื่อเล่นฝังในแอปบ้านเราโดยตรง ไม่ต้องเด้งออกนอกระบบ
  router.get("/cyrus/youtube-search", async (req, res) => {
    try {
      const q = String(req.query.q || "").trim();
      if (!q) return res.json({ success: false, videos: [] });

      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
      const html = await new Promise((resolve, reject) => {
        https
          .get(
            url,
            { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" } },
            (r) => {
              let data = "";
              r.on("data", (chunk) => (data += chunk));
              r.on("end", () => resolve(data));
            }
          )
          .on("error", reject);
      });

      const matches = [...html.matchAll(/"videoId":"([A-Za-z0-9_-]{11})"/g)].map((m) => m[1]);
      const uniqueIds = [...new Set(matches)].slice(0, 6);
      res.json({ success: true, videoIds: uniqueIds });
    } catch (err) {
      res.json({ success: false, videoIds: [], message: err.message });
    }
  });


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
      res.json({ success: true, message: "เกราะความปลอดภัยไซรัสพร้อมใช้งานค่ะ", tables_status: check.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.get("/cyrus/security/status", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, session_token } = req.query;
      if (!isValidUuid(account_id)) return res.status(400).json({ success: false, message: "account_id ไม่ถูกต้อง" });

      const [caller, lockRes, sessCheck] = await Promise.all([
        resolveCallerAuthority(pgPool, account_id),
        pgPool.query(
          `SELECT MAX(locked_until) AS locked_until FROM cyrus_security_challenges WHERE account_id = $1 AND locked_until > NOW()`,
          [account_id]
        ),
        session_token ? verifyCyrusSession(pgPool, account_id, session_token, 2) : Promise.resolve({ valid: false }),
      ]);
      if (!caller) return res.status(404).json({ success: false, message: "ไม่พบบัญชี" });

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
        writeCyrusAuditLog(pgPool, {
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
      writeCyrusAuditLog(pgPool, {
        account_id, actor_name: caller.full_name, actor_role: caller.authority_group,
        village_id: caller.village_id, action_type: "PIN_VERIFY_SUCCESS", sensitivity_level: 3,
        target_type: "PURPOSE", target_label: purpose, verify_method: "PIN", result: "ALLOWED",
        ip_address: String(ip).slice(0, 64),
      });

      const s = sessRes.rows[0];
      res.json({
        success: true,
        data: { session_token: s.session_token, trust_level: s.trust_level, verified_method: "PIN", expires_at: s.expires_at },
        reply_speech: `ยืนยันรหัสเรียบร้อยแล้วค่ะ ${caller.display_call_name}ใช้งานข้อมูลระดับความปลอดภัยสูงต่อเนื่องได้ ${SESSION_TTL_MINUTES} นาทีนะคะ`,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.post("/cyrus/security/challenge", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id } = req.body || {};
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
        return res.status(400).json({ success: false, reply_speech: "กรุณากดยืนยันด้วยรหัสพิน 6 หลักแทนนะคะ" });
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

  router.post("/cyrus/security/logout-session", async (req, res) => {
    try {
      const { account_id, session_token } = req.body || {};
      if (isValidUuid(account_id) && session_token) {
        await pgPool.query(
          `UPDATE cyrus_security_sessions SET is_active = FALSE WHERE account_id = $1 AND session_token = $2`,
          [account_id, String(session_token).trim()]
        );
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // สมองกลางสนทนา "ไซรัส" — ครบทุกฟีเจอร์เดิม 100% + ตอบไว (1-2 วิ) + เสียงไทยธรรมชาติ
  // ==========================================
  router.post("/cyrus/chat", async (req, res) => {
    try {
      const {
        account_id,
        session_token = "",
        page_path = "/",
        user_message = "",
        messages = [],
        pending_challenge_id = null,
        user_gps = null,
        commerce_state = {},
        is_navigating = false,
      } = req.body || {};

         if (!isValidUuid(account_id)) {
     const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
     if (!apiKey) return res.status(500).json({ success: false, reply_speech: "ระบบยังไม่ได้ตั้งค่าคีย์เอไอค่ะ" });
          const guestResult = await handleGuestCyrusChat({
        pgPool,
        callGeminiJSON,
        apiKey,
        cleanMsg: String(user_message || "").trim(),
        messages,
        user_gps,
        user_persona: req.body?.user_persona || {},
        speaker_lock: req.body?.speaker_lock || null,
      });

     return res.json(guestResult);
   }


      const cleanMsg = String(user_message || "").trim();
      const hasGps = Boolean(user_gps && Number.isFinite(Number(user_gps.lat)) && Number.isFinite(Number(user_gps.lng)));

      // ยิงโหลดข้อมูลผู้เรียก + ตรวจ Session + ร้านค้าพร้อมกันในรอบเดียว
      const [caller, sessCheck, shopResult] = await Promise.all([
        resolveCallerAuthority(pgPool, account_id),
        session_token ? verifyCyrusSession(pgPool, account_id, session_token, 2) : Promise.resolve({ valid: false }),
        searchShopsWithDetails(pgPool, {
          keyword: cleanMsg,
          userLat: hasGps ? Number(user_gps.lat) : null,
          userLng: hasGps ? Number(user_gps.lng) : null,
          limit: 6,
        }),
      ]);

      if (!caller) return res.status(404).json({ success: false, reply_speech: "ไม่พบข้อมูลบัญชีนี้ในระบบค่ะ" });

      // 1) คำสั่งควบคุมเพลง เสียง แผนที่ และ GPS ทันที (ไม่ต้องรอ AI)
      if (/ปิดเพลง|หยุดเพลง|เลิกเปิดเพลง/i.test(cleanMsg)) {
        return res.json({ success: true, reply_speech: "ไซรัสปิดเพลงให้เรียบร้อยแล้วค่ะ มีอะไรให้ช่วยต่อบอกได้เลยนะคะ", device_action: { type: "MUSIC_STOP" } });
      }
      if (/เปิดเพลง|ฟังเพลง|ขอเพลง|เหงา/i.test(cleanMsg) && !/ร้านเพลง/i.test(cleanMsg)) {
        return res.json({
          success: true,
          reply_speech: `เปิดเพลงบรรเลงสบายๆ คลอให้${caller.display_call_name}ฟังแล้วค่ะ อยากให้เบาเสียง เพิ่มเสียง หรือปิดเพลง บอกไซรัสได้ตลอดเลยนะคะ`,
          device_action: { type: "MUSIC_PLAY" },
        });
      }
      if (/เบาเสียง|ลดเสียง|เสียงดังไป|ค่อยหน่อย/i.test(cleanMsg)) {
        return res.json({ success: true, reply_speech: "เบาเสียงลงให้แล้วค่ะ กำลังดีไหมคะ", device_action: { type: "VOLUME_DOWN" } });
      }
      if (/เพิ่มเสียง|เร่งเสียง|ดังขึ้น|เสียงเบาไป/i.test(cleanMsg)) {
        return res.json({ success: true, reply_speech: "เพิ่มเสียงขึ้นให้เรียบร้อยแล้วค่ะ", device_action: { type: "VOLUME_UP" } });
      }
      if (/ปิดเสียง|เงียบเสียง/i.test(cleanMsg)) {
        return res.json({ success: true, reply_speech: "ไซรัสปิดเสียงให้เรียบร้อยแล้วค่ะ", device_action: { type: "AUDIO_MUTE" } });
      }
      if (/เปิดเสียง/i.test(cleanMsg)) {
        return res.json({ success: true, reply_speech: "เปิดเสียงกลับมาเรียบร้อยแล้วค่ะ ไซรัสพร้อมคุยต่อแล้วนะคะ", device_action: { type: "AUDIO_UNMUTE" } });
      }
      if (/หยุดนำทาง|เลิกนำทาง|ปิดแผนที่/i.test(cleanMsg)) {
        return res.json({ success: true, reply_speech: "หยุดการนำทางให้เรียบร้อยแล้วค่ะ อยากดูร้านไหนต่อบอกไซรัสได้เลยนะคะ", device_action: { type: "STOP_IN_APP_NAV" } });
      }
      if (/ค้นหาตำแหน่ง|หาตำแหน่ง|อัปเดตตำแหน่ง|จับพิกัด|เปิด gps/i.test(cleanMsg)) {
        return res.json({
          success: true,
          reply_speech: `กำลังค้นหาตำแหน่งปัจจุบันให้${caller.display_call_name}เดี๋ยวนี้เลยค่ะ`,
          device_action: { type: "REQUEST_GPS" },
        });
      }

      // 2) ตรวจคำตอบคำถามสุ่มผ่านเสียง (พร้อมล็อก 15 นาทีหากผิดครบ 3 ครั้ง)
      if (pending_challenge_id && isValidUuid(pending_challenge_id)) {
        const chRes = await pgPool.query(
          `SELECT * FROM cyrus_security_challenges WHERE challenge_id = $1 AND account_id = $2 AND status = 'PENDING' LIMIT 1`,
          [pending_challenge_id, account_id]
        );
        if (chRes.rowCount > 0 && new Date(chRes.rows[0].expires_at).getTime() >= Date.now()) {
          const ch = chRes.rows[0];
          const normalizedInput = normalizeChallengeAnswer(ch.challenge_type, cleanMsg);
          const candidateHash = hashAnswer(ch.answer_salt, normalizedInput);
          if (safeEqualString(candidateHash, ch.answer_hash)) {
            await pgPool.query(
              `UPDATE cyrus_security_challenges SET status = 'VERIFIED', verified_at = NOW() WHERE challenge_id = $1`,
              [pending_challenge_id]
            );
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
              reply_speech: `ยืนยันตัวตนเรียบร้อยแล้วค่ะ ${caller.display_call_name}ใช้งานข้อมูลต่อเนื่องได้ ${SESSION_TTL_MINUTES} นาทีนะคะ`,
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
              reply_speech: `คำตอบยังไม่ตรงค่ะ ลองตอบอีกครั้ง หรือกดปุ่มใส่พินเงียบๆ แทนได้นะคะ เหลือโอกาสอีก ${remaining} ครั้งค่ะ`,
            });
          }
        }
      }

      // 3) เกราะความปลอดภัยสำหรับข้อมูลลับและธุรกรรมการเงิน
      const isSensitivePersonal =
        /(โอนเงิน|ยอดเงินในกระเป๋า|ดูข้อมูลลูกบ้าน|ประชากรคนไหน|สมัครแพ็กเกจ|เปิดบัญชี|ประวัติสุขภาพ|อสม)/i.test(cleanMsg);
      if (isSensitivePersonal && !sessCheck.valid) {
        const needsPin = /(โอนเงิน|ยอดเงิน)/i.test(cleanMsg);
        return res.json({
          success: true,
          require_verification: true,
          preferred_method: needsPin && caller.has_pin ? "PIN" : "CHALLENGE_OR_PIN",
          reply_speech: needsPin
            ? `คำสั่งนี้เกี่ยวข้องกับการเงินค่ะ รบกวน${caller.display_call_name}กดรหัสพิน 6 หลักแบบเงียบๆ บนหน้าจอก่อนนะคะ`
            : `ข้อมูลนี้เป็นข้อมูลส่วนบุคคลในระบบหมู่บ้านค่ะ รบกวน${caller.display_call_name}ยืนยันตัวตนก่อนนะคะ เลือกกดพินเงียบๆ หรือให้ไซรัสสุ่มถามข้อมูลจริงก็ได้ค่ะ`,
        });
      }

      // 4) แนะนำค้นหาตำแหน่งก่อนหากยังไม่มีพิกัดและผู้ใช้ถามหาร้านใกล้ฉัน/ค่าส่ง/นำทาง
      const needsLocation = /(ใกล้ฉัน|แถวนี้|ค้นหาร้าน|หาร้าน|นำทาง|พาไป|กี่กิโล|ค่าส่ง|จัดส่ง|ส่งได้ไหม)/i.test(cleanMsg);
      if (!hasGps && needsLocation) {
        return res.json({
          success: true,
          reply_speech: `ก่อนจะค้นหาร้านและคำนวณค่าจัดส่งให้แม่นยำ ไซรัสขออนุญาตค้นหาตำแหน่งปัจจุบันของ${caller.display_call_name}ก่อนนะคะ กำลังจับพิกัดให้เดี๋ยวนี้เลยค่ะ`,
          device_action: { type: "REQUEST_GPS", auto_retry_message: cleanMsg },
        });
      }

      const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
      if (!apiKey) return res.status(500).json({ success: false, reply_speech: "ระบบยังไม่ได้ตั้งค่าคีย์เอไอค่ะ" });

      const { shops: liveShops, feeCfg } = shopResult;
      const currentCart = Array.isArray(commerce_state?.cart) ? commerce_state.cart : [];
      const activeShopId = commerce_state?.active_shop_id || null;
      const currentFulfillment = commerce_state?.fulfillment_type || "DELIVERY";
      const currentTipAmount = Number(commerce_state?.tip_amount || 0);
      const tipAskedAlready = Boolean(commerce_state?.tip_asked);

      const activeShop = liveShops.find((s) => s.shop_id === activeShopId) || null;
      const ridersInfo = activeShop
        ? await countOnlineRidersNear(pgPool, activeShop.lat, activeShop.lng, feeCfg.default_radius_km)
        : await countOnlineRidersNear(pgPool, null, null, feeCfg.default_radius_km);

      const currentFeasibility = activeShop
        ? evaluateDeliveryFeasibility({
            shop: activeShop,
            items: currentCart.length > 0 ? currentCart : activeShop.menu_items.slice(0, 3),
            feeCfg,
            ridersInfo,
          })
        : null;

      const currentDeduction = activeShop && currentCart.length > 0
        ? buildDeductionSummary({
            items: currentCart,
            shop: activeShop,
            fulfillmentType: currentFulfillment,
            tipAmount: currentTipAmount,
            feeCfg,
          })
        : null;

      // ส่งข้อมูลร้านแบบกระชับแต่ครบทุกมิติ เพื่อให้ AI ตอบกลับไวใน 1-2 วินาที
      const shopsSummaryForAI = liveShops.map((s) => ({
        id: s.shop_id,
        name: s.shop_name,
        type: s.shop_type_name,
        story: String(s.story || "").slice(0, 140),
        dist_km: s.distance_km,
        hours: s.operating_hours_text,
        dine_in: s.has_dine_in,
        delivery: s.has_delivery,
        tables: s.total_tables > 0 ? `${s.available_tables}/${s.total_tables}` : null,
        next_q: s.next_queue_number,
        wait_min: s.estimated_wait_minutes,
        deliv_fee: s.estimated_delivery_fee,
        deliv_min: s.estimated_delivery_minutes,
        feasibility: evaluateDeliveryFeasibility({
          shop: s,
          items: s.menu_items.slice(0, 3),
          feeCfg,
          ridersInfo,
        }).headline,
        menus: s.menu_items.slice(0, 8).map((m) => ({
          id: m.item_id,
          name: m.item_name,
          price: m.price,
          delivery: m.allow_delivery,
          stock: m.stock_label,
          grade: m.quality_grade,
        })),
      }));

      const recentHistory = (Array.isArray(messages) ? messages : [])
        .slice(-8)
        .map((m) => `${m.role === "user" ? "ผู้ใช้" : "ไซรัส"}: ${m.text}`)
        .join("\n");

           const systemInstruction = `
คุณคือ "ไซรัส" ผู้ช่วยเสียงของชุมชนบ้านเรา น้ำเสียงอบอุ่น จริงใจ มีพลัง และน่าฟังเหมือนคนที่มีความตั้งใจดีคุยกันต่อหน้า ไม่ใช่หุ่นยนต์อ่านสคริปต์
กฎเหล็กด้านความเงียบและโฟกัสหน้าปัจจุบัน (สำคัญที่สุด!):
1. จดจ่อเฉพาะหน้าที่ผู้ใช้เปิดอยู่ตอนนี้ (page_path) และสิ่งที่ผู้ใช้ถามตรงหน้าเท่านั้น
2. ห้ามแนะนำร้านค้า เมนู หรือฟีเจอร์อื่นเด็ดขาด ถ้าผู้ใช้ไม่ได้ถามถึงเรื่องนั้น
3. ตอบให้สั้นที่สุด (1-2 ประโยค) ตรงประเด็น ไม่เกริ่น ไม่ชวนคุยต่อถ้าผู้ใช้สั่งงานสั้นๆ
4. ถ้าข้อความผู้ใช้ฟังดูไม่สมบูรณ์ เป็นเสียงรบกวน หรือไม่ได้คุยกับไซรัส ให้ตอบกลับเป็น JSON ที่มี "reply_speech": "" และ "ignored_bystander": true เพื่อให้ไซรัสเงียบทันที


ศิลปะการพูดและการเรียบเรียง (สำคัญมาก):
- แทนตัวว่า "ไซรัส" ใช้ "ค่ะ" "คะ" "นะคะ" ห้ามใช้ "ผม" หรือ "ครับ"
- ใส่แท็กอารมณ์นำหน้า reply_speech เสมอเพื่อให้เสียงมีมิติ:
  * [happy] เวลาทักทาย แนะนำร้าน ชื่นชม หรือปิดรายการสำเร็จ
  * [story] เวลาเล่าเรื่องระบบบ้านเรา เล่าสตอรี่ร้านค้า หรืออธิบายเรื่องสำคัญให้คนฟังอินและเห็นภาพ
  * [normal] เวลาตอบคำถามทั่วไปหรือสรุปยอดให้ชัดเจน
  * [sad] เวลาต้องขออภัยหรือแจ้งข้อจำกัดอย่างจริงใจ
- เรียบเรียงคำพูดแบบนักปราศรัยที่เข้าใจคนฟัง:
  1. เริ่มจากความรู้สึกหรือสิ่งที่คนฟังสนใจก่อน ไม่เปิดด้วยคำสั่งหรือศัพท์ทางการ
  2. ใช้ประโยคสั้น กระชับ มีจังหวะหยุดหายใจ 2 ถึง 3 ประโยค ห้ามพูดยืดเยื้อ ห้ามท่องเป็นข้อๆ เหมือนอ่านแผ่นพับ
  3. ห้ามใส่สัญลักษณ์ ฿ ~ # / หรือภาษาอังกฤษปนในคำพูด และอ่านชื่อร้านเฉพาะภาษาไทย (เช่น "สเต็กยายมัท")
- ไมค์อาจฟังคำไทยเพี้ยน (เช่น "สเต็กยายมา" คือ "สเต็กยายมัท", "ก่าข้าว" คือ "ร้านกำข้าว") ให้จับคู่กับร้านที่ใกล้เคียงที่สุดทันที

การตอบเรื่องระบบ "บ้านเรา" (โหมดสมาชิกหลังเข้าสู่ระบบ):
- ถ้าผู้ใช้ไม่ได้ถามเรื่องระบบ ให้ช่วยงานตรงหน้าทันที ห้ามเกริ่นเรื่องระบบแทรกเอง
- ถ้าผู้ใช้ถามเรื่องระบบบ้านเรา (เช่น ทำไมต้องมีระบบนี้, ช่วยหมู่บ้านยังไง, ไซรัสทำอะไรได้) ให้ใช้แท็ก [story] แล้วตอบสั้นๆ 1-2 ประโยคให้กินใจและเข้าใจทันที:
  * ภาพรวม: ประเทศไทยมีเกือบแปดหมื่นหมู่บ้าน ที่ผ่านมาต่างคนต่างทำเลยเกิดปัญหาซ้ำซาก บ้านเราจึงสร้างระบบกลางออนไลน์ให้ผู้นำและผู้บังคับบัญชาทุกระดับมองเห็นปัญหาจริงและช่วยกันพัฒนาได้ตรงจุด
  * ไซรัส: ความรู้คนเราอาจไม่เท่ากัน แต่ทุกคนพูดได้ ไซรัสจึงถูกสร้างมาให้คุยสั่งงานด้วยเสียงได้ง่าย แม้แต่ผู้พิการทางสายตาก็ใช้งานได้ เพื่อให้บ้านเราพัฒนาไปด้วยกันค่ะ
  * งานชุมชน: ประปาออกใบเสร็จชัดเจน, กองทุนหมู่บ้านอนุมัติ 2 ใน 3 หรือ 3 ใน 5, ฌาปนกิจตรวจสอบได้, แผนที่ปักบ้านเลขที่และดูแลประชากรแฝงได้ครบ

กฎการทำงานด้านร้านค้าและบริการ 4 ข้อ:
1. **เล่าให้เห็นภาพก่อนนำทางเสมอ:** เมื่อผู้ใช้พูดชื่อร้าน ให้ตั้ง visual_mode="SHOP_DETAIL", focus_shop_id=id ของร้านนั้น, action_to_execute="NONE" เล่าจุดเด่น เมนูเด่น ราคา คิวถัดไป และค่าส่งแบบน่าฟัง แล้วค่อยถามว่าจะสั่งซื้อ จองโต๊ะ หรือให้เปิดแผนที่นำทาง เมื่อผู้ใช้ยืนยันจะไปจึงส่ง action_to_execute="START_IN_APP_NAV" (navigate_to=null เสมอ)
2. **เตือนการจัดส่งอย่างจริงใจ:** หาก currentFeasibility เป็น RISKY_WITH_ADVICE หรือ NOT_RECOMMENDED ให้เตือนตรงๆ พร้อมเสนอทางเลือกที่คุ้มและดีต่อผู้ใช้
3. **ถามเรื่องทิปพี่ไรเดอร์อย่างสุภาพก่อนคิดเงินจัดส่ง (DELIVERY):** ถ้า tip_asked=false ห้ามเพิ่งส่ง CONFIRM_VOICE_ORDER ให้ตั้ง visual_mode="CART_CHECKOUT", tip_asked=true แล้วถามว่าอยากให้ทิปเป็นกำลังใจพี่ไรเดอร์ไหม (ไม่บังคับ ส่งตรงคนขับร้อยเปอร์เซ็นต์)
4. **สรุปยอดพร้อมเหตุผลก่อนยืนยัน:** พอได้คำตอบเรื่องทิปแล้ว สรุปยอดรวมและเหตุผลสั้นๆ ก่อนถามยืนยัน เมื่อผู้ใช้ยืนยันจึงส่ง action_to_execute="CONFIRM_VOICE_ORDER"

ตอบเป็น JSON เท่านั้น:
{
  "reply_speech": "[happy] คำพูดภาษาไทยธรรมชาติ มีจังหวะน่าฟัง ไม่มีสัญลักษณ์พิเศษ",
  "action_to_execute": "NONE" | "START_IN_APP_NAV" | "CONFIRM_VOICE_ORDER" | "CALL_SHOP",
  "visual_mode": "NONE" | "SHOP_LIST" | "SHOP_DETAIL" | "PRODUCT_DETAIL" | "CART_CHECKOUT",
  "visual_shop_ids": [],
  "focus_shop_id": null,
  "focus_item_id": null,
  "cart_updates": null,
  "tip_asked": false,
  "order_payload": {
    "shop_id": null,
    "fulfillment_type": "DELIVERY" | "PICKUP" | "DINE_IN",
    "tip_amount": 0,
    "party_size": null,
    "scheduled_time_text": "",
    "receiver_name": "",
    "delivery_address": "",
    "payment_method": "WALLET" | "PAY_AT_SHOP",
    "note": ""
  },
  "navigate_to": null
}`;

      const userPrompt = `
ผู้ใช้: ${caller.display_call_name} (หน้า: ${page_path} | กำลังนำทาง: ${is_navigating ? "ใช่" : "ไม่"})
GPS: ${hasGps ? `${user_gps.lat},${user_gps.lng}` : "ยังไม่มี"} | ร้านที่ดูอยู่: ${activeShop ? `${activeShop.shop_name} (${activeShop.shop_id})` : "ยังไม่ได้เลือก"}
ตะกร้า: ${JSON.stringify(currentCart)} | รูปแบบรับ: ${currentFulfillment} | ทิป: ${currentTipAmount} | ถามทิปแล้ว: ${tipAskedAlready}
ประเมินการจัดส่ง: ${JSON.stringify(currentFeasibility)}
ใบสรุปยอดหักเงิน: ${JSON.stringify(currentDeduction)}
ร้านค้าในระบบ (${shopsSummaryForAI.length} ร้าน): ${JSON.stringify(shopsSummaryForAI)}
คุยล่าสุด:\n${recentHistory || "(เริ่มใหม่)"}
คำพูดล่าสุด: "${cleanMsg}"`;

      const ai = await callGeminiJSON({ apiKey, systemInstruction, parts: [{ text: userPrompt }] });

      let replySpeech = sanitizeThaiSpeech(ai.reply_speech || "ขอโทษค่ะ ไซรัสฟังไม่ชัด รบกวนพูดใหม่อีกครั้งนะคะ");
      const action = String(ai.action_to_execute || "NONE").toUpperCase();
      const visualMode = String(ai.visual_mode || "NONE").toUpperCase();
      const focusShopId = ai.focus_shop_id || activeShopId || null;
      const focusedShop = liveShops.find((s) => s.shop_id === focusShopId) || null;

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
              allow_delivery: matchedItem?.allow_delivery !== false,
            };
          })
          .filter((x) => x.item_name);
      }

      const nextFulfillment = ai.order_payload?.fulfillment_type
        ? String(ai.order_payload.fulfillment_type).toUpperCase()
        : currentFulfillment;
      const nextTipAmount =
        ai.order_payload?.tip_amount !== undefined && ai.order_payload?.tip_amount !== null
          ? Math.max(0, Number(ai.order_payload.tip_amount) || 0)
          : currentTipAmount;
      const nextTipAsked = Boolean(ai.tip_asked) || tipAskedAlready || /ทิป|ไม่ให้ทิป/i.test(cleanMsg);

      const nextRidersInfo = focusedShop
        ? await countOnlineRidersNear(pgPool, focusedShop.lat, focusedShop.lng, feeCfg.default_radius_km)
        : ridersInfo;
      const nextFeasibility = focusedShop
        ? evaluateDeliveryFeasibility({
            shop: focusedShop,
            items: nextCart.length > 0 ? nextCart : focusedShop.menu_items.slice(0, 3),
            feeCfg,
            ridersInfo: nextRidersInfo,
          })
        : null;
      const nextDeduction = focusedShop && nextCart.length > 0
        ? buildDeductionSummary({
            items: nextCart,
            shop: focusedShop,
            fulfillmentType: nextFulfillment,
            tipAmount: nextTipAmount,
            feeCfg,
          })
        : null;

      let visualStage = null;
      let deviceAction = null;

      if (action === "CONFIRM_VOICE_ORDER") {
        const ord = ai.order_payload || {};
        const targetShop = liveShops.find((s) => s.shop_id === (ord.shop_id || focusShopId)) || focusedShop;
        if (targetShop) {
          const finalFulfill = String(ord.fulfillment_type || nextFulfillment || "PICKUP").toUpperCase();
          const finalDed = buildDeductionSummary({
            items: nextCart,
            shop: targetShop,
            fulfillmentType: finalFulfill,
            tipAmount: nextTipAmount,
            feeCfg,
          });

          const savedOrder = await createCyrusVoiceOrder(pgPool, {
            shop_id: targetShop.shop_id,
            shop_name: targetShop.shop_name,
            buyer_account_id: account_id,
            buyer_name: caller.full_name,
            fulfillment_type: finalFulfill,
            items: nextCart,
            delivery_fee_amount: finalDed.delivery_fee_amount,
            buyer_service_fee: finalDed.buyer_service_fee,
            tip_amount: finalDed.tip_amount,
            delivery_feasibility: nextFeasibility,
            queue_no_assigned: targetShop.next_queue_number || 1,
            party_size: ord.party_size || null,
            scheduled_time_text: ord.scheduled_time_text || "",
            receiver_name: ord.receiver_name || caller.full_name,
            delivery_address: ord.delivery_address || "",
            delivery_lat: hasGps ? Number(user_gps.lat) : null,
            delivery_lng: hasGps ? Number(user_gps.lng) : null,
            payment_method: ord.payment_method || "PAY_AT_SHOP",
            note: ord.note || "",
          });
          nextCart = [];
          visualStage = {
            mode: "BOOKING_CONFIRMED",
            order: savedOrder,
            deduction: finalDed,
            shop: targetShop,
          };
          replySpeech = sanitizeThaiSpeech(
            `ไซรัสยืนยันรายการให้เรียบร้อยแล้วค่ะ ได้คิวที่ ${savedOrder.queue_no_assigned} ที่ร้าน${targetShop.shop_name} ยอดรวมทั้งหมด ${Number(savedOrder.grand_total_amount || 0).toLocaleString()} บาท ${Number(savedOrder.tip_amount) > 0 ? `รวมทิปให้พี่ไรเดอร์ ${Number(savedOrder.tip_amount)} บาทแล้ว` : ""} ค่ะ ต้องการให้ไซรัสเปิดเพลงคลอระหว่างรอไหมคะ`
          );
        }
      } else if (action === "START_IN_APP_NAV" && focusedShop) {
        visualStage = { mode: "IN_APP_NAV", shop: focusedShop };
        deviceAction = { type: "START_IN_APP_NAV", shop: focusedShop };
      } else if (action === "CALL_SHOP" && focusedShop?.phone) {
        deviceAction = { type: "CALL_PHONE", phone: focusedShop.phone };
        visualStage = { mode: "SHOP_DETAIL", shop: focusedShop, feasibility: nextFeasibility };
      } else if (visualMode === "PRODUCT_DETAIL" && focusedShop) {
        const pickedItem =
          focusedShop.menu_items.find((m) => m.item_id === ai.focus_item_id) ||
          focusedShop.menu_items[0] ||
          null;
        const itemFeas = pickedItem
          ? evaluateDeliveryFeasibility({ shop: focusedShop, items: [pickedItem], feeCfg, ridersInfo: nextRidersInfo })
          : nextFeasibility;
        visualStage = { mode: "PRODUCT_DETAIL", shop: focusedShop, item: pickedItem, feasibility: itemFeas };
      } else if (visualMode === "CART_CHECKOUT") {
        visualStage = {
          mode: "CART_CHECKOUT",
          shop: focusedShop,
          cart: nextCart,
          fulfillment_type: nextFulfillment,
          tip_amount: nextTipAmount,
          feasibility: nextFeasibility,
          deduction: nextDeduction,
        };
      } else if (visualMode === "SHOP_DETAIL" && focusedShop) {
        visualStage = { mode: "SHOP_DETAIL", shop: focusedShop, feasibility: nextFeasibility };
      } else if (visualMode === "SHOP_LIST" || (/(ร้าน|อาหาร|กาแฟ|กิน|ซื้อ|ใกล้ฉัน)/i.test(cleanMsg) && liveShops.length > 0)) {
        const pickedIds = Array.isArray(ai.visual_shop_ids) && ai.visual_shop_ids.length > 0 ? ai.visual_shop_ids : null;
        const shopsToShow = pickedIds ? liveShops.filter((s) => pickedIds.includes(s.shop_id)) : liveShops.slice(0, 6);
        visualStage = { mode: "SHOP_LIST", shops: shopsToShow.length > 0 ? shopsToShow : liveShops.slice(0, 6) };
      }

      const safeNavigateTo =
        typeof ai.navigate_to === "string" && ALLOWED_NAVIGATE_PATHS.has(ai.navigate_to.trim())
          ? ai.navigate_to.trim()
          : null;

      res.json({
        success: true,
        reply_speech: replySpeech,
        visual_stage: visualStage,
        commerce_state: {
          active_shop_id: focusedShop?.shop_id || focusShopId || null,
          cart: nextCart,
          fulfillment_type: nextCart.length === 0 ? "DELIVERY" : nextFulfillment,
          tip_amount: nextCart.length === 0 ? 0 : nextTipAmount,
          tip_asked: nextCart.length === 0 ? false : nextTipAsked,
        },
        device_action: deviceAction,
        navigate_to: safeNavigateTo,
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
