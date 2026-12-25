const express = require("express");
const crypto = require("crypto");
const https = require("https");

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
    .update(`${salt}:${String(canonicalValue || "").trim()}`)
    .digest("hex");
}

function hashScryptPin(pin, salt) {
  return crypto.scryptSync(String(pin), String(salt), 64).toString("hex");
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

// ฟังก์ชันยิง HTTPS ไปหา Gemini (UTF-8 ครบชุด ไม่มีภาษาไทยเพี้ยน + ลองใหม่เมื่อเจอ 503)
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
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          parsed = { raw };
        }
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
  cleaned = cleaned
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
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
            maxOutputTokens: 1500,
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
          if (res.status === 503 && attempt === 1) {
            await sleep(1500);
            continue;
          }
          break;
        }

        const text = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (!text) {
          lastError = new Error("คำตอบจาก Gemini ว่างเปล่า");
          break;
        }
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

// เตรียมตารางความปลอดภัยอัตโนมัติ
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

// ดึงข้อมูลตัวตนและระดับสิทธิ์ผู้ถาม 4 ระดับจากฐานข้อมูลจริง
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

// ตรวจรหัส PIN 6 หลักของบัญชี (รองรับทั้งแบบ scrypt + pin_salt และแบบเดิมไม่มี salt)
async function verifyAccountSecurityPin(pgPool, accountId, inputPin) {
  const cleanPin = String(inputPin || "").trim();
  if (!/^\d{6}$/.test(cleanPin)) {
    return { ok: false, code: "INVALID_FORMAT", message: "กรุณากดรหัส PIN ตัวเลข 6 หลักค่ะ" };
  }

  const res = await pgPool.query(
    `SELECT * FROM user_security_pins WHERE account_id = $1 LIMIT 1`,
    [accountId]
  );

  if (res.rows.length === 0) {
    return {
      ok: false,
      code: "NO_PIN",
      message: "บัญชีนี้ยังไม่ได้ตั้งรหัส PIN 6 หลักค่ะ สามารถกดเลือก 'สุ่มถามข้อมูลจริงแทน' เพื่อยืนยันตัวตนได้เลยนะคะ",
    };
  }

  const row = res.rows[0];
  if (row.locked_until && new Date(row.locked_until) > new Date()) {
    const remainMin = Math.max(
      1,
      Math.ceil((new Date(row.locked_until).getTime() - Date.now()) / 60000)
    );
    return {
      ok: false,
      code: "LOCKED",
      locked_until: row.locked_until,
      message: `รหัส PIN ถูกล็อกชั่วคราวเนื่องจากกรอกผิดหลายครั้ง กรุณารออีกประมาณ ${remainMin} นาทีนะคะ`,
    };
  }

  // รองรับทั้งแบบใหม่ (มี pin_salt -> scryptSync) และแบบเดิม (pin_salt ว่าง -> เทียบ pin_hash)
  let isMatch = false;
  if (row.pin_salt && String(row.pin_salt).trim() !== "") {
    const computed = hashScryptPin(cleanPin, row.pin_salt);
    isMatch = safeEqualString(computed, row.pin_hash);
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
        ? "รหัส PIN ไม่ถูกต้องครบ 5 ครั้งแล้วค่ะ ระบบล็อกชั่วคราว 15 นาทีเพื่อความปลอดภัยนะคะ"
        : `รหัส PIN ไม่ถูกต้องค่ะ (ผิดครั้งที่ ${nextFail} จาก 5 ครั้ง)`,
    };
  }

  if (Number(row.failed_attempts || 0) > 0 || row.locked_until) {
    await pgPool.query(
      `UPDATE user_security_pins SET failed_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE account_id = $1`,
      [accountId]
    );
  }

  return { ok: true, usedLegacyFormat: !row.pin_salt };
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

// ตรวจสอบ Trust Session ว่ายังใช้งานได้อยู่หรือไม่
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

function describePageContext(pagePath) {
  const p = String(pagePath || "/").toLowerCase();
  if (p === "/" || p.startsWith("/home")) return "หน้าหลักชุมชนและฟีดข่าวสารหมู่บ้าน";
  if (p.includes("wallet")) return "หน้ากระเป๋าเงิน (Banrao Wallet)";
  if (p.includes("shop") || p.includes("market") || p.includes("store")) return "หน้าร้านค้าและตลาดชุมชน";
  if (p.includes("water")) return "หน้าระบบประปาหมู่บ้าน";
  if (p.includes("chat")) return "หน้าห้องแชตสื่อสารชุมชน";
  if (p.includes("video") || p.includes("story")) return "หน้าวิดีโอและเรื่องราวชุมชน";
  if (p.includes("profile")) return "หน้าข้อมูลโปรไฟล์ผู้ใช้งาน";
  if (p.includes("committee") || p.includes("position")) return "หน้าคณะกรรมการและตำแหน่งในหมู่บ้าน";
  if (p.includes("shipper") || p.includes("rider")) return "หน้าระบบไรเดอร์และขนส่งชุมชน";
  return `หน้า ${pagePath || "/"}`;
}

function createCyrusCoreRoutes(pgPool) {
  const router = express.Router();
  router.use(express.json({ limit: "5mb" }));

  ensureCyrusSecurityTables(pgPool);

  // 0. ตรวจสุขภาพเกราะความปลอดภัยไซรัส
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

  // 1. ตรวจสอบสถานะสิทธิ์และ Trust Session ปัจจุบันของผู้ใช้
  router.get("/cyrus/security/status", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, session_token } = req.query;
      if (!isValidUuid(account_id)) {
        return res.status(400).json({ success: false, message: "account_id ไม่ถูกต้อง" });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, message: "ไม่พบบัญชีผู้ใช้งาน" });

      const lockRes = await pgPool.query(
        `SELECT MAX(locked_until) AS locked_until
         FROM cyrus_security_challenges
         WHERE account_id = $1 AND locked_until > NOW()`,
        [account_id]
      );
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
          is_locked: Boolean(lockRes.rows[0]?.locked_until),
          locked_until: lockRes.rows[0]?.locked_until || null,
          session_verified: Boolean(sessCheck.valid),
          session_expires_at: sessCheck.session?.expires_at || null,
          trust_level: sessCheck.session?.trust_level || 1,
          verified_method: sessCheck.session?.verified_method || null,
        },
      });
    } catch (err) {
      console.error("[cyrus/security/status] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 2. ยืนยันตัวตนด้วยรหัส PIN 6 หลัก (กดเงียบบนหน้าจอ -> เปิดสิทธิ์ Trust Level 3 นาน 10 นาที)
  router.post("/cyrus/security/verify-pin", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, pin, purpose = "GLOBAL_CYRUS_ACCESS" } = req.body || {};
      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";

      if (!isValidUuid(account_id)) {
        return res.status(400).json({ success: false, reply_speech: "ไม่พบรหัสบัญชีผู้ใช้งานค่ะ" });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) {
        return res.status(404).json({ success: false, reply_speech: "ไม่พบข้อมูลบัญชีนี้ในระบบค่ะ" });
      }

      const pinCheck = await verifyAccountSecurityPin(pgPool, account_id, pin);
      if (!pinCheck.ok) {
        await writeCyrusAuditLog(pgPool, {
          account_id,
          actor_name: caller.full_name,
          actor_role: caller.authority_group,
          village_id: caller.village_id,
          action_type: "PIN_VERIFY_FAILED",
          sensitivity_level: 3,
          target_type: "PURPOSE",
          target_label: purpose,
          verify_method: "PIN",
          result: pinCheck.code === "LOCKED" ? "LOCKED" : "DENIED",
          reason: pinCheck.message,
          ip_address: String(ip).slice(0, 64),
        });
        return res.status(pinCheck.code === "LOCKED" ? 429 : 401).json({
          success: false,
          code: pinCheck.code,
          remaining_attempts: pinCheck.remaining_attempts,
          reply_speech: pinCheck.message,
        });
      }

      const sessionToken = crypto.randomBytes(32).toString("hex");
      const sessRes = await pgPool.query(
        `INSERT INTO cyrus_security_sessions (
           session_token, account_id, verified_method, trust_level, is_active, expires_at
         ) VALUES (
           $1, $2, 'PIN', 3, TRUE, NOW() + ($3 || ' minutes')::interval
         ) RETURNING session_token, trust_level, expires_at`,
        [sessionToken, account_id, String(SESSION_TTL_MINUTES)]
      );

      await writeCyrusAuditLog(pgPool, {
        account_id,
        actor_name: caller.full_name,
        actor_role: caller.authority_group,
        village_id: caller.village_id,
        action_type: "PIN_VERIFY_SUCCESS",
        sensitivity_level: 3,
        target_type: "PURPOSE",
        target_label: purpose,
        verify_method: "PIN",
        result: "ALLOWED",
        reason: `Granted Trust Level 3 session for ${SESSION_TTL_MINUTES} minutes`,
        ip_address: String(ip).slice(0, 64),
      });

      const session = sessRes.rows[0];
      res.json({
        success: true,
        data: {
          session_token: session.session_token,
          trust_level: session.trust_level,
          verified_method: "PIN",
          expires_at: session.expires_at,
          ttl_minutes: SESSION_TTL_MINUTES,
        },
        reply_speech: `ยืนยันรหัส PIN เรียบร้อยแล้วค่ะ ${caller.display_call_name}ใช้งานข้อมูลระดับความปลอดภัยสูงต่อเนื่องได้ ${SESSION_TTL_MINUTES} นาทีนะคะ`,
      });
    } catch (err) {
      console.error("[cyrus/security/verify-pin] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 3. สร้างคำถามสุ่มยืนยันตัวตนจากข้อมูลจริง (Dynamic Challenge)
  router.post("/cyrus/security/challenge", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, purpose = "CITIZEN_360_ACCESS" } = req.body || {};
      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";

      if (!isValidUuid(account_id)) {
        return res.status(400).json({ success: false, reply_speech: "ไม่พบรหัสบัญชีผู้ใช้งานค่ะ" });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, reply_speech: "ไม่พบข้อมูลบัญชีนี้ในระบบค่ะ" });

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
        return res.status(429).json({
          success: false,
          is_locked: true,
          locked_until: lockRes.rows[0].locked_until,
          reply_speech: `ขออภัยค่ะ บัญชีนี้ตอบคำถามยืนยันตัวตนผิดครบ 3 ครั้ง ระบบล็อกชั่วคราว รบกวนรออีกประมาณ ${remainMin} นาทีนะคะ`,
        });
      }

      const lastRes = await pgPool.query(
        `SELECT challenge_type FROM cyrus_security_challenges WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [account_id]
      );
      const available = buildAvailableChallenges(caller, lastRes.rows[0]?.challenge_type || null);
      if (available.length === 0) {
        return res.status(400).json({
          success: false,
          reply_speech: "บัญชีนี้ยังไม่มีข้อมูลพื้นฐานสำหรับสุ่มถามค่ะ กรุณากดยืนยันด้วยรหัส PIN 6 หลักแทนนะคะ",
        });
      }

      const picked = available[crypto.randomInt(0, available.length)];
      const salt = crypto.randomBytes(16).toString("hex");
      const answerHash = hashAnswer(salt, picked.canonicalAnswer);

      await pgPool.query(
        `UPDATE cyrus_security_challenges SET status = 'EXPIRED' WHERE account_id = $1 AND status = 'PENDING'`,
        [account_id]
      );

      const ins = await pgPool.query(
        `INSERT INTO cyrus_security_challenges (
           account_id, challenge_type, question_speech, answer_salt, answer_hash,
           attempts, max_attempts, status, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5, 0, $6, 'PENDING', NOW() + ($7 || ' seconds')::interval
         ) RETURNING challenge_id, challenge_type, question_speech, expires_at`,
        [account_id, picked.type, picked.question, salt, answerHash, MAX_WRONG_ATTEMPTS, String(CHALLENGE_TTL_SECONDS)]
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

  // 4. ตรวจคำตอบคำถามสุ่ม -> ออก Trust Session ระดับ 2 นาน 10 นาที
  router.post("/cyrus/security/verify", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, challenge_id, answer } = req.body || {};
      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";

      if (!isValidUuid(account_id) || !isValidUuid(challenge_id)) {
        return res.status(400).json({ success: false, reply_speech: "ข้อมูลคำถามยืนยันตัวตนไม่ครบถ้วนค่ะ" });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      const chRes = await pgPool.query(
        `SELECT * FROM cyrus_security_challenges WHERE challenge_id = $1 AND account_id = $2 LIMIT 1`,
        [challenge_id, account_id]
      );
      if (chRes.rowCount === 0) {
        return res.status(404).json({ success: false, reply_speech: "ไม่พบคำถามยืนยันตัวตนชุดนี้ค่ะ" });
      }

      const ch = chRes.rows[0];
      if (ch.status !== "PENDING") {
        return res.status(400).json({ success: false, reply_speech: "คำถามยืนยันตัวตนชุดนี้หมดอายุแล้วค่ะ รบกวนขอคำถามใหม่นะคะ" });
      }
      if (new Date(ch.expires_at).getTime() < Date.now()) {
        await pgPool.query(`UPDATE cyrus_security_challenges SET status = 'EXPIRED' WHERE challenge_id = $1`, [challenge_id]);
        return res.status(400).json({ success: false, expired: true, reply_speech: "คำถามยืนยันตัวตนหมดเวลาแล้วค่ะ เดี๋ยวไซรัสสุ่มคำถามใหม่ให้นะคะ" });
      }

      const normalizedInput = normalizeChallengeAnswer(ch.challenge_type, answer);
      const candidateHash = hashAnswer(ch.answer_salt, normalizedInput);
      const isMatch = safeEqualString(candidateHash, ch.answer_hash);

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
            reply_speech: `คำตอบยังไม่ถูกต้องและครบ 3 ครั้งแล้วค่ะ ไซรัสขอล็อกสิทธิ์ชั่วคราว ${LOCK_MINUTES} นาทีเพื่อความปลอดภัยนะคะ`,
          });
        }

        await pgPool.query(`UPDATE cyrus_security_challenges SET attempts = $1 WHERE challenge_id = $2`, [nextAttempts, challenge_id]);
        await writeCyrusAuditLog(pgPool, {
          account_id,
          actor_name: caller?.full_name,
          actor_role: caller?.authority_group,
          village_id: caller?.village_id,
          action_type: "SECURITY_VERIFY_FAILED",
          sensitivity_level: 2,
          verify_method: ch.challenge_type,
          result: "DENIED",
          reason: `Wrong answer (${nextAttempts}/${MAX_WRONG_ATTEMPTS})`,
          ip_address: String(ip).slice(0, 64),
        });
        return res.status(401).json({
          success: false,
          remaining_attempts: remaining,
          reply_speech: `คำตอบยังไม่ตรงกับข้อมูลในระบบค่ะ ลองตอบใหม่อีกครั้งนะคะ (เหลือโอกาสอีก ${remaining} ครั้งค่ะ)`,
        });
      }

      await pgPool.query(
        `UPDATE cyrus_security_challenges SET status = 'VERIFIED', verified_at = NOW() WHERE challenge_id = $1`,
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
        reason: `Granted Trust Level 2 session for ${SESSION_TTL_MINUTES} minutes`,
        ip_address: String(ip).slice(0, 64),
      });

      const session = sessRes.rows[0];
      res.json({
        success: true,
        data: {
          session_token: session.session_token,
          trust_level: session.trust_level,
          verified_method: "DYNAMIC_CHALLENGE",
          expires_at: session.expires_at,
          ttl_minutes: SESSION_TTL_MINUTES,
        },
        reply_speech: `ยืนยันตัวตนเรียบร้อยแล้วค่ะ ไซรัสเปิดสิทธิ์ให้ใช้งานข้อมูลต่อเนื่อง ${SESSION_TTL_MINUTES} นาทีนะคะ`,
      });
    } catch (err) {
      console.error("[cyrus/security/verify] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 5. ปิดสิทธิ์ Trust Session ทันที
  router.post("/cyrus/security/logout-session", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, session_token } = req.body || {};
      if (isValidUuid(account_id) && session_token) {
        await pgPool.query(
          `UPDATE cyrus_security_sessions SET is_active = FALSE WHERE account_id = $1 AND session_token = $2`,
          [account_id, String(session_token).trim()]
        );
      }
      res.json({ success: true, message: "ล็อกสิทธิ์ความปลอดภัยเรียบร้อยแล้วค่ะ" });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 6. ดูประวัติสมุดตรวจทาน (Audit Logs)
  router.get("/cyrus/security/audit-logs", async (req, res) => {
    try {
      await ensureCyrusSecurityTables(pgPool);
      const { account_id, limit = 30 } = req.query;
      if (!isValidUuid(account_id)) return res.status(400).json({ success: false, message: "account_id ไม่ถูกต้อง" });
      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) return res.status(404).json({ success: false, message: "ไม่พบบัญชี" });

      const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
      let logsRes;
      if (caller.is_admin) {
        logsRes = await pgPool.query(`SELECT * FROM cyrus_audit_logs ORDER BY created_at DESC LIMIT $1`, [safeLimit]);
      } else if (caller.is_village_leader && caller.village_id) {
        logsRes = await pgPool.query(
          `SELECT * FROM cyrus_audit_logs WHERE village_id = $1 OR account_id = $2 ORDER BY created_at DESC LIMIT $3`,
          [caller.village_id, account_id, safeLimit]
        );
      } else {
        logsRes = await pgPool.query(
          `SELECT * FROM cyrus_audit_logs WHERE account_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [account_id, safeLimit]
        );
      }
      res.json({ success: true, data: logsRes.rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 7. สมองกลางสนทนากับ "ไซรัส" ประจำทุกหน้า (รองรับตอบคำถามสุ่มด้วยเสียง + จับบริบทหน้าเว็บ + เตรียมเสียบ Citizen 360° วันที่ 3)
  // ==========================================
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
      } = req.body || {};

      const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "";
      if (!isValidUuid(account_id)) {
        return res.status(400).json({
          success: false,
          reply_speech: "กรุณาเข้าสู่ระบบก่อนคุยกับไซรัสนะคะ",
        });
      }

      const caller = await resolveCallerAuthority(pgPool, account_id);
      if (!caller) {
        return res.status(404).json({ success: false, reply_speech: "ไม่พบข้อมูลบัญชีนี้ในระบบค่ะ" });
      }

      const cleanMsg = String(user_message || "").trim();

      // กรณีมีคำถามสุ่มรอคำตอบอยู่ -> ตรวจคำตอบทันทีผ่านเสียง/ข้อความได้เลย!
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
              await pgPool.query(
                `UPDATE cyrus_security_challenges SET status = 'VERIFIED', verified_at = NOW() WHERE challenge_id = $1`,
                [pending_challenge_id]
              );
              const newToken = crypto.randomBytes(32).toString("hex");
              const sessRes = await pgPool.query(
                `INSERT INTO cyrus_security_sessions (
                   session_token, account_id, verified_method, trust_level, is_active, expires_at
                 ) VALUES ($1, $2, 'DYNAMIC_CHALLENGE', 2, TRUE, NOW() + ($3 || ' minutes')::interval)
                 RETURNING session_token, trust_level, expires_at`,
                [newToken, account_id, String(SESSION_TTL_MINUTES)]
              );
              await writeCyrusAuditLog(pgPool, {
                account_id,
                actor_name: caller.full_name,
                actor_role: caller.authority_group,
                village_id: caller.village_id,
                action_type: "VOICE_CHALLENGE_VERIFY_SUCCESS",
                sensitivity_level: 2,
                verify_method: ch.challenge_type,
                result: "ALLOWED",
                ip_address: String(ip).slice(0, 64),
              });
              const s = sessRes.rows[0];
              return res.json({
                success: true,
                reply_speech: `ยืนยันตัวตนเรียบร้อยแล้วค่ะ ${caller.display_call_name}เปิดสิทธิ์ใช้งานข้อมูลสำคัญต่อเนื่อง ${SESSION_TTL_MINUTES} นาทีนะคะ ต้องการให้ไซรัสช่วยเช็กข้อมูลอะไรต่อดีคะ?`,
                challenge_cleared: true,
                session_update: {
                  session_token: s.session_token,
                  trust_level: s.trust_level,
                  verified_method: "DYNAMIC_CHALLENGE",
                  expires_at: s.expires_at,
                },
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
                  success: true,
                  challenge_cleared: true,
                  is_locked: true,
                  reply_speech: `คำตอบยังไม่ถูกต้องและครบ 3 ครั้งแล้วค่ะ ไซรัสขอล็อกสิทธิ์ความปลอดภัยชั่วคราว ${LOCK_MINUTES} นาทีนะคะ`,
                });
              }
              await pgPool.query(
                `UPDATE cyrus_security_challenges SET attempts = $1 WHERE challenge_id = $2`,
                [nextAttempts, pending_challenge_id]
              );
              return res.json({
                success: true,
                keep_challenge: true,
                reply_speech: `คำตอบยังไม่ตรงกับข้อมูลในระบบค่ะ ลองตอบอีกครั้ง หรือกดปุ่มใส่รหัส PIN เงียบๆ ด้านล่างแทนก็ได้นะคะ (เหลือโอกาสอีก ${remaining} ครั้งค่ะ)`,
              });
            }
          }
        }
      }

      // เช็กสถานะ Trust Session ปัจจุบัน
      const sessCheck = session_token
        ? await verifyCyrusSession(pgPool, account_id, session_token, 2)
        : { valid: false };

      // ตรวจคำสั่งที่ต้องใช้เกราะความปลอดภัย (ข้อมูลลูกบ้าน, แพ็กเกจ, Wallet, โอนเงิน, สุขภาพ)
      const isSensitiveQuery =
        /(โอนเงิน|จ่ายเงิน|ยอดเงิน|wallet|วอลเล็ต|วอลเล็ท|เปิดบัญชี|แพ็กเกจ|package|ลูกบ้าน|ประชากรคนไหน|ประวัติ|สุขภาพ|อสม|ตำแหน่งของ)/i.test(
          cleanMsg
        );

      if (isSensitiveQuery && !sessCheck.valid) {
        const needsPin = /(โอนเงิน|จ่ายเงิน|ยอดเงิน|wallet|วอลเล็ต|วอลเล็ท)/i.test(cleanMsg);
        return res.json({
          success: true,
          require_verification: true,
          preferred_method: needsPin && caller.has_pin ? "PIN" : "CHALLENGE_OR_PIN",
          reply_speech: needsPin
            ? `คำสั่งนี้เกี่ยวข้องกับการเงินและข้อมูลส่วนบุคคลค่ะ เพื่อความปลอดภัย รบกวน${caller.display_call_name}กดรหัส PIN 6 หลักแบบเงียบๆ บนหน้าจอก่อนนะคะ (ห้ามพูดรหัส PIN ออกเสียงนะคะ)`
            : `ข้อมูลนี้เป็นข้อมูลส่วนบุคคลในระบบหมู่บ้านค่ะ เพื่อความปลอดภัย รบกวน${caller.display_call_name}ยืนยันตัวตนก่อนนะคะ เลือกกดรหัส PIN เงียบๆ หรือให้ไซรัสสุ่มถามข้อมูลจริงก็ได้ค่ะ`,
        });
      }

      const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
      if (!apiKey) {
        return res.status(500).json({
          success: false,
          reply_speech: "ระบบยังไม่ได้ตั้งค่า GEMINI_API_KEY ค่ะ",
        });
      }

      const recentHistory = (Array.isArray(messages) ? messages : [])
        .slice(-10)
        .map((m) => `${m.role === "user" ? "ผู้ใช้" : "ไซรัส"}: ${m.text}`)
        .join("\n");

      const pageDesc = describePageContext(page_path);

      const systemInstruction = `
คุณคือ "ไซรัส" (Cyrus) ผู้ช่วย AI หญิงประจำแพลตฟอร์มชุมชน "บ้านเรา (Banrao)" ที่ติดตามดูแลผู้ใช้ได้ทุกหน้า
บุคลิก:
- เป็นผู้หญิง พูดแทนตัวเองว่า "ไซรัส" เสมอ (ห้ามใช้ "ผม" หรือ "ครับ" เด็ดขาด!)
- ใช้คำลงท้ายสุภาพผู้หญิงให้ถูกหลักภาษาไทย: บอกเล่าใช้ "ค่ะ", คำถามใช้ "คะ", อ่อนโยนใช้ "นะคะ" (ห้ามเขียน "นะค่ะ")
- อบอุ่น เป็นธรรมชาติ กระชับ ฟังลื่นหู เรียกผู้ใช้ว่า "${caller.display_call_name}"

บริบทขณะนี้:
- ผู้ใช้งานกำลังเปิดอยู่ที่: ${pageDesc} (เส้นทาง ${page_path})
- สิทธิ์ของผู้ใช้: ${caller.authority_group} (ตำแหน่ง: ${caller.positions.join(", ") || "สมาชิกชุมชน"})
- สถานะการยืนยันความปลอดภัย: ${sessCheck.valid ? `ยืนยันตัวตนผ่านแล้ว (ระดับ ${sessCheck.session.trust_level})` : "ยังไม่ยืนยันตัวตน"}

ความสามารถและเส้นทางนำทางที่ช่วยพาไปได้ (ใส่ใน navigate_to หากผู้ใช้สั่งเปิดหน้า):
- "/manage-population" : จัดการทะเบียนบ้านและประชากร (มีไซรัสช่วยเพิ่มบ้าน/สแกนบัตร)
- "/wallet" หรือ "/banrao-wallet" : กระเป๋าเงิน Banrao Wallet
- "/" : หน้าหลักชุมชน

หมายเหตุสำหรับเฟสปัจจุบัน:
- ขณะนี้ระบบเกราะความปลอดภัยและไซรัสประจำทุกหน้าพร้อมทำงานแล้ว ส่วนปลั๊กอินค้นหาข้อมูลลูกบ้าน 360 องศา และโอนเงินด้วยเสียงกำลังจะเสียบเพิ่มในขั้นตอนถัดไป หากผู้ใช้ถามข้อมูลเจาะลึกของลูกบ้านหรือสั่งโอนเงินหลังยืนยันตัวตนผ่านแล้ว ให้ตอบอย่างสุภาพว่าตอนนี้ยืนยันสิทธิ์ผ่านเรียบร้อยแล้ว และระบบกำลังเชื่อมต่อปลั๊กอินข้อมูล 360 องศาในวันพรุ่งนี้

ตอบกลับเป็น JSON เท่านั้น:
{
  "reply_speech": "คำพูดภาษาไทยแบบผู้หญิงที่กระชับ เป็นธรรมชาติ",
  "navigate_to": null
}
`;

      const ai = await callGeminiJSON({
        apiKey,
        systemInstruction,
        parts: [
          {
            text: `ประวัติการคุยล่าสุด:\n${recentHistory || "(เริ่มใหม่)"}\n\nคำพูดล่าสุดของ${caller.display_call_name}: "${cleanMsg}"`,
          },
        ],
      });

      res.json({
        success: true,
        reply_speech:
          ai.reply_speech || "ขออภัยค่ะ ไซรัสได้ยินไม่ค่อยชัด ลองพูดอีกครั้งนะคะ",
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
