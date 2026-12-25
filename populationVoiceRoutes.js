const express = require("express");
const https = require("https");

const GEMINI_HOST = "generativelanguage.googleapis.com";
const PREFERRED_MODELS = [
  process.env.GEMINI_MODEL || "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
];

const THAI_MONTHS = [
  "มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน",
  "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม",
];

const OCCUPANCY_LABELS = {
  OWNER_OCCUPIED: "บ้านพักอาศัยส่วนตัว",
  RENTED: "บ้านเช่า / ห้องเช่า",
  HOTEL_RESORT: "โรงแรม / รีสอร์ท / ที่พัก",
  COMMERCIAL: "ร้านค้า / เชิงพาณิชย์",
  EMPTY: "บ้านว่าง / ร้าง",
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(v) {
  return typeof v === "string" && UUID_REGEX.test(v.trim());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getBangkokDateString(dateInput = new Date()) {
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

// ฟังก์ชันยิง HTTPS มาตรฐานของ Node.js (ประกอบ Buffer UTF-8 ครบชุด ไม่มีภาษาไทยเพี้ยน)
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
      res.on("data", (chunk) => { chunks.push(chunk); });
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
        resolve({ status: res.statusCode || 0, data: parsed });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Gemini API timeout"));
    });
    req.on("error", (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

async function discoverFlashModels(cleanKey) {
  try {
    const res = await httpsJsonRequest(
      "GET",
      `/v1beta/models?key=${encodeURIComponent(cleanKey)}`,
      null,
      15000
    );
    if (res.status !== 200 || !Array.isArray(res.data?.models)) return [];
    return res.data.models
      .filter((m) => {
        const name = String(m.name || "");
        const methods = Array.isArray(m.supportedGenerationMethods)
          ? m.supportedGenerationMethods
          : [];
        return (
          methods.includes("generateContent") &&
          /flash/i.test(name) &&
          !/(tts|image|audio|embedding|live|robotics|computer-use)/i.test(name)
        );
      })
      .map((m) => String(m.name).replace(/^models\//, ""))
      .sort((a, b) => (/gemini-3/i.test(a) ? 0 : 1) - (/gemini-3/i.test(b) ? 0 : 1))
      .slice(0, 6);
  } catch {
    return [];
  }
}

function validateThaiCitizenId(raw) {
  const cleaned = String(raw || "").replace(/\D/g, "");
  if (cleaned.length !== 13) {
    return { cleaned, is13Digits: false, isMod11Valid: false };
  }
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(cleaned[i]) * (13 - i);
  }
  const checkDigit = (11 - (sum % 11)) % 10;
  return {
    cleaned,
    is13Digits: true,
    isMod11Valid: checkDigit === Number(cleaned[12]),
  };
}

function formatCitizenIdDisplay(raw) {
  const v = String(raw || "").replace(/\D/g, "");
  if (v.length !== 13) return raw || "-";
  return `${v.slice(0, 1)}-${v.slice(1, 5)}-${v.slice(5, 10)}-${v.slice(10, 12)}-${v.slice(12, 13)}`;
}

function normalizeDobToCE(dobStr) {
  if (!dobStr) return null;
  const s = String(dobStr).trim().slice(0, 10);
  const match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!match) return null;
  let year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year > 2400) year -= 543;
  if (year < 1850 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function formatThaiDobSpeech(dobCE) {
  const clean = normalizeDobToCE(dobCE);
  if (!clean) return "ไม่ระบุ";
  const [y, m, d] = clean.split("-").map(Number);
  return `${d} ${THAI_MONTHS[m - 1] || ""} ${y + 543}`;
}

function normalizeOccupancyStatus(val) {
  const v = String(val || "").toUpperCase().trim();
  if (["OWNER_OCCUPIED", "RENTED", "HOTEL_RESORT", "COMMERCIAL", "EMPTY"].includes(v)) {
    return v;
  }
  if (/HOTEL|RESORT|โรงแรม|รีสอร์ท|โฮมสเตย์/.test(String(val || ""))) return "HOTEL_RESORT";
  if (/RENT|เช่า|หอพัก/.test(String(val || ""))) return "RENTED";
  if (/COMMERCE|SHOP|ร้านค้า/.test(String(val || ""))) return "COMMERCIAL";
  if (/EMPTY|ว่าง|ร้าง/.test(String(val || ""))) return "EMPTY";
  return "OWNER_OCCUPIED";
}

function extractJsonObject(rawText) {
  if (!rawText) throw new Error("AI ไม่ได้ส่งข้อความตอบกลับ");
  let cleaned = String(rawText).trim();
  cleaned = cleaned.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned);
}

async function callGeminiJSON({ apiKey, systemInstruction, parts }) {
  const cleanKey = String(apiKey || "").trim();
  let modelsToTry = [...new Set(PREFERRED_MODELS.filter(Boolean))];
  let lastError = null;
  let triedDiscovery = false;

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const requestBody = {
          contents: [{ role: "user", parts }],
          generationConfig: {
            temperature: 0.2,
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
          console.error(`[Gemini:${model}] (รอบ ${attempt}) HTTP ${res.status}:`, msg);
          lastError = new Error(`[${res.status}] ${msg}`);

          if (res.status === 401 || res.status === 403 || /API key|API_KEY_INVALID|leaked|revoked/i.test(msg)) {
            throw lastError;
          }
          if (res.status === 503 && attempt === 1) {
            await sleep(1500);
            continue;
          }
          if (res.status === 404 && !triedDiscovery) {
            triedDiscovery = true;
            const discovered = await discoverFlashModels(cleanKey);
            for (const dm of discovered) {
              if (!modelsToTry.includes(dm)) modelsToTry.push(dm);
            }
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
        console.error(`[Gemini:${model}] error:`, err.message);
        lastError = err;
        if (/\[401\]|\[403\]|API key|API_KEY_INVALID|leaked|revoked/i.test(err.message)) {
          throw err;
        }
        break;
      }
    }
  }

  throw lastError || new Error("ไม่สามารถเชื่อมต่อ Gemini API ได้");
}

function buildFriendlyError(rawErr) {
  if (/API key|API_KEY_INVALID|leaked|revoked|\[403\]|\[401\]/i.test(rawErr)) {
    return "รหัส GEMINI_API_KEY ใน Railway ไม่ถูกต้องหรือถูกระงับค่ะ กรุณากดสร้างคีย์ใหม่ใน Google AI Studio แล้วนำไปเปลี่ยนใน Railway นะคะ";
  }
  if (/\[503\]|high demand|overloaded|UNAVAILABLE/i.test(rawErr)) {
    return "ตอนนี้เซิร์ฟเวอร์ AI มีผู้ใช้งานพร้อมกันเยอะชั่วคราวค่ะ รบกวนพูดตอบประโยคเมื่อสักครู่อีกครั้งนะคะ";
  }
  if (/\[429\]|quota|RESOURCE_EXHAUSTED/i.test(rawErr)) {
    return "โควต้าการใช้งาน Gemini API เต็มชั่วคราวค่ะ กรุณารอสัก 1 นาทีแล้วลองใหม่อีกครั้งนะคะ";
  }
  return "ขออภัยค่ะ ระบบเชื่อมต่อผู้ช่วยไซรัสขัดข้องชั่วคราว ลองพูดใหม่อีกครั้งนะคะ";
}

// ดึงข้อมูลสรุปหมู่บ้านครบทุกมิติ (เป้าหมาย + ยอดจริง + ผู้มาอาศัยแฝงวันนี้/เมื่อวาน + ตำแหน่งผู้เรียก)
async function fetchVillageBriefing(pgPool, villageId, accountId = null) {
  const vRes = await pgPool.query(
    `SELECT v.village_id, v.village_no, v.village_name,
            COALESCE(v.household_count, 0)::int AS target_houses,
            COALESCE(v.population_count, 0)::int AS target_population,
            v.headman_lat, v.headman_lng,
            t.tambon_name_th, a.amphure_name_th, p.province_name_th
     FROM villages v
     LEFT JOIN sys_tambons t ON t.tambon_id = v.tambon_id
     LEFT JOIN sys_amphures a ON a.amphure_id = t.amphure_id
     LEFT JOIN sys_provinces p ON p.province_id = a.province_id
     WHERE v.village_id = $1
     LIMIT 1`,
    [villageId]
  );
  const village = vRes.rows[0] || {
    village_id: villageId,
    village_no: "-",
    village_name: "",
    target_houses: 0,
    target_population: 0,
  };

  const hRes = await pgPool.query(
    `SELECT h.household_id, h.house_no, h.occupancy_status, h.latitude, h.longitude,
            COALESCE(h.expected_member_count, 0)::int AS expected_member_count,
            (
              SELECT COUNT(*)::int
              FROM household_members m
              WHERE m.household_id = h.household_id
                AND COALESCE(m.status, 'ACTIVE') = 'ACTIVE'
                AND COALESCE(m.living_status, 'LIVING_HERE') = 'LIVING_HERE'
            ) AS current_count,
            (
              SELECT COUNT(*)::int
              FROM household_members m
              WHERE m.household_id = h.household_id
            ) AS total_records_count
     FROM households h
     WHERE h.village_id = $1
     ORDER BY h.house_no ASC`,
    [villageId]
  );
  const households = hRes.rows || [];

  const actualHouses = households.length;
  const actualPopulation = households.reduce(
    (sum, h) => sum + Number(h.current_count || 0),
    0
  );

  const incompleteHouses = households
    .map((h) => {
      const cur = Number(h.current_count || 0);
      const exp = Number(h.expected_member_count || 0);
      return {
        household_id: h.household_id,
        house_no: h.house_no,
        current_count: cur,
        expected_member_count: exp,
        missing: Math.max(0, exp - cur),
      };
    })
    .filter((h) => h.missing > 0);

  const totalMissingInHouses = incompleteHouses.reduce((s, h) => s + h.missing, 0);

  // ดึงรายงานผู้มาอาศัยแฝงใหม่ (วันนี้และเมื่อวาน) จากบ้านเช่า / โรงแรม / รีสอร์ท หรือ NON_REGISTERED
  const floatingRes = await pgPool.query(
    `SELECT m.member_id, m.first_name, m.last_name, m.nickname, m.relationship,
            m.resident_type, m.origin_location, m.nationality, m.is_foreigner, m.created_at,
            h.household_id, h.house_no, h.occupancy_status
     FROM household_members m
     JOIN households h ON h.household_id = m.household_id
     WHERE h.village_id = $1
       AND COALESCE(m.status, 'ACTIVE') = 'ACTIVE'
       AND COALESCE(m.living_status, 'LIVING_HERE') = 'LIVING_HERE'
       AND (
         m.resident_type = 'NON_REGISTERED'
         OR h.occupancy_status IN ('RENTED', 'HOTEL_RESORT', 'HOTEL', 'RESORT')
       )
       AND m.created_at >= NOW() - INTERVAL '48 hours'
     ORDER BY m.created_at DESC
     LIMIT 25`,
    [villageId]
  );

  const todayStr = getBangkokDateString(new Date());
  const yesterdayStr = getBangkokDateString(new Date(Date.now() - 86400000));

  const floatingArrivals = (floatingRes.rows || [])
    .map((r) => {
      const recDate = getBangkokDateString(r.created_at);
      let dayLabel = null;
      if (recDate === todayStr) dayLabel = "วันนี้";
      else if (recDate === yesterdayStr) dayLabel = "เมื่อวาน";
      if (!dayLabel) return null;
      return {
        ...r,
        day_label: dayLabel,
        place_type_label:
          OCCUPANCY_LABELS[r.occupancy_status] ||
          (r.resident_type === "NON_REGISTERED" ? "บ้านเช่า/พักอาศัยแฝง" : "ที่พัก"),
      };
    })
    .filter(Boolean);

  // ดึงตำแหน่งและชื่อเล่นจริงของผู้ใช้งาน (เพื่อให้ไซรัสเรียกชื่อได้เป็นกันเอง เช่น "ผู้ใหญ่สมปอง")
  let callerInfo = {
    first_name: "",
    last_name: "",
    nickname: "",
    position_title: "",
    display_call_name: "",
  };

  if (isValidUuid(accountId)) {
    try {
      const userRes = await pgPool.query(
        `SELECT up.first_name, up.last_name, up.nickname, ua.role
         FROM user_accounts ua
         LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
         WHERE ua.account_id = $1
         LIMIT 1`,
        [accountId]
      );
      const posRes = await pgPool.query(
        `SELECT COALESCE(NULLIF(TRIM(upos.custom_position_title), ''), sp.position_name) AS position_title
         FROM user_positions upos
         LEFT JOIN sys_positions sp ON sp.position_id = upos.position_id
         WHERE upos.account_id = $1
           AND COALESCE(upos.is_active, true) = true
         ORDER BY upos.id DESC
         LIMIT 1`,
        [accountId]
      );

      const u = userRes.rows[0] || {};
      const posTitle = String(posRes.rows[0]?.position_title || "").trim();
      const shortName = String(u.nickname || u.first_name || "").trim();

      let callName = shortName ? `คุณ${shortName}` : "";
      if (/ผู้ใหญ่บ้าน/.test(posTitle) && !/ผู้ช่วย/.test(posTitle)) {
        callName = `ผู้ใหญ่${shortName}`;
      } else if (/ผู้ช่วยผู้ใหญ่บ้าน/.test(posTitle)) {
        callName = `ผู้ช่วย${shortName}`;
      } else if (/กำนัน/.test(posTitle)) {
        callName = `กำนัน${shortName}`;
      } else if (/อสม/.test(posTitle)) {
        callName = `อสม.${shortName}`;
      }

      callerInfo = {
        first_name: u.first_name || "",
        last_name: u.last_name || "",
        nickname: u.nickname || "",
        position_title: posTitle,
        display_call_name: callName,
      };
    } catch {}
  }

  const targetHouses = Number(village.target_houses || 0);
  const targetPop = Number(village.target_population || 0);
  const isTargetSet = targetHouses > 0 && targetPop > 0;
  const missingHousesToTarget = isTargetSet ? Math.max(0, targetHouses - actualHouses) : 0;
  const missingPopToTarget = isTargetSet ? Math.max(0, targetPop - actualPopulation) : 0;
  const isAllComplete =
    isTargetSet &&
    missingHousesToTarget === 0 &&
    missingPopToTarget === 0 &&
    totalMissingInHouses === 0;

  return {
    village,
    households,
    caller_info: callerInfo,
    stats: {
      target_houses: targetHouses,
      target_population: targetPop,
      actual_houses: actualHouses,
      actual_population: actualPopulation,
      is_target_set: isTargetSet,
      missing_houses_to_target: missingHousesToTarget,
      missing_pop_to_target: missingPopToTarget,
      incomplete_houses: incompleteHouses,
      total_missing_in_houses: totalMissingInHouses,
      is_all_complete: isAllComplete,
    },
    floating_arrivals: floatingArrivals,
  };
}

module.exports = function createPopulationVoiceRoutes(pgPool) {
  const router = express.Router();
  router.use(express.json({ limit: "15mb" }));

  // ==========================================
  // 0. ตรวจสอบสถานะ Gemini API Key
  // ==========================================
  router.get("/ai/health", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        has_key: false,
        message: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Railway (banrao-api)",
      });
    }
    try {
      const check = await httpsJsonRequest(
        "GET",
        `/v1beta/models?key=${encodeURIComponent(apiKey)}`,
        null,
        15000
      );
      if (check.status !== 200) {
        return res.status(check.status || 500).json({
          success: false,
          has_key: true,
          key_tail: apiKey.slice(-4),
          gemini_status: check.status,
          error: check.data?.error?.message || "Gemini key rejected",
        });
      }
      const flashModels = (check.data?.models || [])
        .map((m) => String(m.name || "").replace(/^models\//, ""))
        .filter((n) => /flash/i.test(n) && !/(tts|image|audio)/i.test(n))
        .slice(0, 6);

      res.json({
        success: true,
        has_key: true,
        key_tail: apiKey.slice(-4),
        available_flash_models: flashModels,
        message: "เชื่อมต่อไซรัส (Gemini API) สำเร็จพร้อมใช้งานทุกโหมด!",
      });
    } catch (err) {
      res.status(500).json({ success: false, has_key: true, error: err.message });
    }
  });

  // ==========================================
  // 1. สรุปข้อมูลหมู่บ้านแบบครบทุกมิติสำหรับหน้าเดียว & คำทักทายของไซรัส
  // ==========================================
  router.get("/ai/population-briefing/:village_id", async (req, res) => {
    try {
      const { village_id } = req.params;
      const { account_id = null } = req.query;
      const data = await fetchVillageBriefing(pgPool, village_id, account_id);
      res.json({ success: true, data });
    } catch (err) {
      console.error("[population-briefing] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 2. บันทึกเป้าหมายการลงพื้นที่ (ตาราง villages: household_count, population_count)
  // ==========================================
  router.put("/ai/village-targets/:village_id", async (req, res) => {
    try {
      const { village_id } = req.params;
      const targetHouses = Math.max(0, parseInt(req.body?.target_houses ?? 0, 10) || 0);
      const targetPop = Math.max(0, parseInt(req.body?.target_population ?? 0, 10) || 0);

      const upd = await pgPool.query(
        `UPDATE villages
         SET household_count = $1, population_count = $2
         WHERE village_id = $3
         RETURNING village_id, village_no, village_name, household_count, population_count`,
        [targetHouses, targetPop, village_id]
      );
      if (upd.rowCount === 0) {
        return res.status(404).json({ success: false, message: "ไม่พบข้อมูลหมู่บ้านนี้" });
      }
      res.json({ success: true, message: "บันทึกเป้าหมายการลงพื้นที่สำเร็จ", data: upd.rows[0] });
    } catch (err) {
      console.error("[village-targets] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 3. เพิ่ม/แก้ไขบ้านแบบครบทุกคอลัมน์ (รองรับ occupancy_status + พิกัด GPS)
  // ==========================================
  router.post("/ai/households", async (req, res) => {
    try {
      const {
        village_id,
        house_no,
        expected_member_count = 1,
        occupancy_status = "OWNER_OCCUPIED",
        latitude = null,
        longitude = null,
        created_by = null,
      } = req.body || {};

      const cleanHouseNo = String(house_no || "").trim();
      if (!village_id || !cleanHouseNo) {
        return res.status(400).json({ success: false, message: "กรุณาระบุรหัสหมู่บ้านและบ้านเลขที่" });
      }

      const dup = await pgPool.query(
        `SELECT household_id FROM households WHERE village_id = $1 AND TRIM(house_no) = $2 LIMIT 1`,
        [village_id, cleanHouseNo]
      );
      if (dup.rowCount > 0) {
        return res.status(400).json({
          success: false,
          message: `บ้านเลขที่ ${cleanHouseNo} มีอยู่ในหมู่บ้านนี้แล้วค่ะ`,
        });
      }

      const occ = normalizeOccupancyStatus(occupancy_status);
      const expCount = occ === "EMPTY" ? 0 : Math.max(0, parseInt(expected_member_count, 10) || 1);
      const latVal = latitude !== null && latitude !== "" && !Number.isNaN(Number(latitude)) ? Number(latitude) : null;
      const lngVal = longitude !== null && longitude !== "" && !Number.isNaN(Number(longitude)) ? Number(longitude) : null;
      const creator = isValidUuid(created_by) ? created_by : null;

      const ins = await pgPool.query(
        `INSERT INTO households (
           village_id, house_no, expected_member_count, occupancy_status, latitude, longitude, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [village_id, cleanHouseNo, expCount, occ, latVal, lngVal, creator]
      );
      res.json({ success: true, message: "เพิ่มข้อมูลบ้านสำเร็จ", data: ins.rows[0] });
    } catch (err) {
      console.error("[ai/households POST] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.put("/ai/households/:household_id", async (req, res) => {
    try {
      const { household_id } = req.params;
      const {
        house_no,
        expected_member_count,
        occupancy_status,
        latitude,
        longitude,
      } = req.body || {};

      const oldRes = await pgPool.query(
        `SELECT * FROM households WHERE household_id = $1 LIMIT 1`,
        [household_id]
      );
      if (oldRes.rowCount === 0) {
        return res.status(404).json({ success: false, message: "ไม่พบข้อมูลบ้านหลังนี้" });
      }
      const old = oldRes.rows[0];
      const nextHouseNo = String(house_no || old.house_no || "").trim();
      const nextOcc = occupancy_status ? normalizeOccupancyStatus(occupancy_status) : (old.occupancy_status || "OWNER_OCCUPIED");
      const nextExp =
        expected_member_count !== undefined && expected_member_count !== ""
          ? Math.max(0, parseInt(expected_member_count, 10) || 0)
          : (old.expected_member_count || 0);
      const nextLat =
        latitude !== undefined && latitude !== null && latitude !== "" && !Number.isNaN(Number(latitude))
          ? Number(latitude)
          : old.latitude;
      const nextLng =
        longitude !== undefined && longitude !== null && longitude !== "" && !Number.isNaN(Number(longitude))
          ? Number(longitude)
          : old.longitude;

      const upd = await pgPool.query(
        `UPDATE households
         SET house_no = $1, expected_member_count = $2, occupancy_status = $3, latitude = $4, longitude = $5
         WHERE household_id = $6
         RETURNING *`,
        [nextHouseNo, nextExp, nextOcc, nextLat, nextLng, household_id]
      );
      res.json({ success: true, message: "แก้ไขข้อมูลบ้านสำเร็จ", data: upd.rows[0] });
    } catch (err) {
      console.error("[ai/households PUT] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 4. เปลี่ยนสถานะการอยู่อาศัย (ซิงก์ทั้ง status และ living_status ให้ตรงกันทั้งระบบ)
  // ==========================================
  router.put("/ai/household-members/:member_id/living-status", async (req, res) => {
    try {
      const { member_id } = req.params;
      const raw = String(req.body?.living_status || "LIVING_HERE").toUpperCase();
      const livingStatus = ["LIVING_HERE", "MOVED_AWAY", "DECEASED"].includes(raw)
        ? raw
        : "LIVING_HERE";
      const status = livingStatus === "LIVING_HERE" ? "ACTIVE" : "INACTIVE";

      const upd = await pgPool.query(
        `UPDATE household_members
         SET living_status = $1, status = $2
         WHERE member_id = $3
         RETURNING member_id, household_id, first_name, last_name, status, living_status`,
        [livingStatus, status, member_id]
      );
      if (upd.rowCount === 0) {
        return res.status(404).json({ success: false, message: "ไม่พบข้อมูลสมาชิก" });
      }
      res.json({ success: true, message: "อัปเดตสถานะสำเร็จ", data: upd.rows[0] });
    } catch (err) {
      console.error("[living-status] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 5. โหมดสแกนบัตรประชาชน / พาสปอร์ต ด้วย AI Vision
  // ==========================================
  router.post("/ai/scan-id-card", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        message: "ระบบยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Railway (banrao-api)",
      });
    }

    const { image_base64, mime_type = "image/jpeg", village_id = null } = req.body || {};
    if (!image_base64) {
      return res.status(400).json({
        success: false,
        message: "กรุณาถ่ายรูปหรือเลือกรูปภาพบัตรประชาชนก่อนกดสแกน",
      });
    }

    try {
      let cleanBase64 = String(image_base64).trim();
      let detectedMime = mime_type || "image/jpeg";
      const dataUrlMatch = cleanBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (dataUrlMatch) {
        detectedMime = dataUrlMatch[1];
        cleanBase64 = dataUrlMatch[2];
      }

      const systemInstruction = `
คุณคือระบบอ่านข้อมูลจากภาพบัตรประจำตัวประชาชนไทย และหนังสือเดินทาง (Passport) เพื่อกรอกเข้าทะเบียนประชากรหมู่บ้านอย่างแม่นยำ 100%

กติกาการแกะข้อมูล:
1. ตรวจสอบว่าเป็น "บัตรประชาชนไทย" (is_foreigner = false) หรือ "พาสปอร์ต/บัตรต่างชาติ" (is_foreigner = true)
2. กรณีบัตรประชาชนไทย:
   - citizen_id: ตัวเลข 13 หลักล้วนๆ ไม่มีขีด ไม่มีช่องว่าง
   - แยกคำนำหน้าชื่อ (นาย / นาง / นางสาว / ด.ช. / ด.ญ. / เด็กชาย / เด็กหญิง) ออกจาก first_name เสมอ
     * นาย / ด.ช. / เด็กชาย -> gender = "MALE"
     * นาง / นางสาว / ด.ญ. / เด็กหญิง -> gender = "FEMALE"
   - date_of_birth: แปลงเป็น ค.ศ. รูปแบบ "YYYY-MM-DD" เสมอ (หากบนบัตรเป็น พ.ศ. ให้ลบ 543)
   - house_no: ดึงเฉพาะบ้านเลขที่จากบรรทัดที่อยู่บนบัตร (เช่น "25/3")
   - address_full: ข้อความที่อยู่ทั้งหมดที่อ่านได้บนบัตร
   - nationality: "ไทย"
3. กรณีพาสปอร์ต / ชาวต่างชาติ:
   - is_foreigner = true, passport_no ตัวพิมพ์ใหญ่ทั้งหมด, nationality ชื่อสัญชาติภาษาไทย
4. หากภาพไม่ชัดหรือไม่ใช่บัตรประจำตัว ให้ตั้ง readable = false พร้อมเหตุผลใน unreadable_reason

ตอบกลับเป็น JSON เท่านั้น:
{
  "readable": true,
  "unreadable_reason": "",
  "is_foreigner": false,
  "citizen_id": "",
  "passport_no": "",
  "nationality": "ไทย",
  "title": "",
  "first_name": "",
  "last_name": "",
  "gender": "MALE",
  "date_of_birth": "",
  "house_no": "",
  "address_full": ""
}
`;

      const ai = await callGeminiJSON({
        apiKey,
        systemInstruction,
        parts: [
          { text: "กรุณาอ่านข้อมูลจากภาพบัตรประจำตัวนี้ให้ครบถ้วนและแม่นยำตามรูปแบบ JSON ที่กำหนด" },
          { inlineData: { mimeType: detectedMime, data: cleanBase64 } },
        ],
      });

      if (ai.readable === false) {
        return res.status(400).json({
          success: false,
          message: ai.unreadable_reason || "ภาพไม่ชัดหรือไม่พบบัตรประชาชน กรุณาถ่ายใหม่อีกครั้งนะคะ",
        });
      }

      const isForeigner = Boolean(ai.is_foreigner);
      const idCheck = validateThaiCitizenId(ai.citizen_id);
      const cleanCitizenId = isForeigner ? null : idCheck.cleaned || null;
      const cleanPassport = isForeigner
        ? String(ai.passport_no || "").trim().toUpperCase() || null
        : null;
      const dobCE = normalizeDobToCE(ai.date_of_birth);

      let birthDay = "";
      let birthMonth = "";
      let birthYearBE = "";
      if (dobCE) {
        const [y, m, d] = dobCE.split("-").map(Number);
        birthDay = String(d);
        birthMonth = String(m);
        birthYearBE = String(y + 543);
      }

      const extractedHouseNo = String(ai.house_no || "").trim();

      let matchedHousehold = null;
      if (village_id && extractedHouseNo) {
        const hRes = await pgPool.query(
          `SELECT h.*,
                  (SELECT COUNT(*)::int FROM household_members m WHERE m.household_id = h.household_id) AS current_count
           FROM households h
           WHERE h.village_id = $1 AND TRIM(h.house_no) = $2
           LIMIT 1`,
          [village_id, extractedHouseNo]
        );
        if (hRes.rowCount > 0) matchedHousehold = hRes.rows[0];
      }

      let duplicateMember = null;
      const idToCheck = isForeigner ? cleanPassport : cleanCitizenId;
      if (idToCheck) {
        const idCol = isForeigner ? "passport_no" : "citizen_id";
        const dupRes = await pgPool.query(
          `SELECT m.member_id, m.household_id, m.first_name, m.last_name, m.resident_type, m.status, h.house_no
           FROM household_members m
           LEFT JOIN households h ON h.household_id = m.household_id
           WHERE m.${idCol} = $1
           LIMIT 1`,
          [idToCheck]
        );
        if (dupRes.rowCount > 0) duplicateMember = dupRes.rows[0];
      }

      res.json({
        success: true,
        data: {
          is_foreigner: isForeigner,
          citizen_id: cleanCitizenId || "",
          citizen_id_formatted: cleanCitizenId ? formatCitizenIdDisplay(cleanCitizenId) : "",
          citizen_id_valid: isForeigner ? true : idCheck.is13Digits && idCheck.isMod11Valid,
          passport_no: cleanPassport || "",
          nationality: isForeigner ? String(ai.nationality || "").trim() : "ไทย",
          title: String(ai.title || "").trim(),
          first_name: String(ai.first_name || "").trim(),
          last_name: String(ai.last_name || "").trim(),
          gender: ["MALE", "FEMALE", "OTHER"].includes(String(ai.gender || "").toUpperCase())
            ? String(ai.gender).toUpperCase()
            : "",
          date_of_birth: dobCE || "",
          dob_thai_display: dobCE ? formatThaiDobSpeech(dobCE) : "",
          birth_day: birthDay,
          birth_month: birthMonth,
          birth_year: birthYearBE,
          house_no: extractedHouseNo,
          address_full: String(ai.address_full || "").trim(),
        },
        matched_household: matchedHousehold,
        duplicate_member: duplicateMember,
      });
    } catch (err) {
      console.error("[scan-id-card] error:", err);
      const rawErr = String(err?.message || "Unknown error");
      res.status(500).json({
        success: false,
        message: buildFriendlyError(rawErr),
        debug_error: rawErr,
      });
    }
  });

  // ==========================================
  // 6. โหมดสนทนาด้วยเสียง "ไซรัส (Cyrus)" — ผู้ช่วยหญิง เสียงไทยธรรมชาติ
  // ==========================================
  router.post("/ai/population-assistant", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        reply_speech: "ระบบยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Railway ค่ะ",
        debug_error: "Missing GEMINI_API_KEY",
      });
    }

    const {
      village_id,
      account_id = null,
      user_name = "ผู้ใช้งาน",
      user_message = "",
      messages = [],
      draft_state = {},
      current_gps = null,
    } = req.body || {};

    if (!village_id) {
      return res.status(400).json({
        success: false,
        reply_speech: "ไม่พบรหัสหมู่บ้านของบัญชีนี้ค่ะ กรุณารีเฟรชหน้าแล้วลองใหม่อีกครั้งนะคะ",
      });
    }

    try {
      const briefing = await fetchVillageBriefing(pgPool, village_id, account_id);
      const { village, households, stats, floating_arrivals, caller_info } = briefing;
      const callName = caller_info.display_call_name || `คุณ${user_name}`;

      let activeHouse = null;
      if (draft_state?.active_household_id) {
        activeHouse = households.find(
          (h) => String(h.household_id) === String(draft_state.active_household_id)
        );
      } else if (draft_state?.active_house_no) {
        activeHouse = households.find(
          (h) => String(h.house_no).trim() === String(draft_state.active_house_no).trim()
        );
      }

      let activeMembers = [];
      if (activeHouse) {
        const memRes = await pgPool.query(
          `SELECT member_id, citizen_id, passport_no, is_foreigner, nationality,
                  first_name, last_name, nickname, gender, date_of_birth,
                  resident_type, relationship, status, living_status, is_head_of_household,
                  origin_location, note
           FROM household_members
           WHERE household_id = $1
           ORDER BY status DESC, is_head_of_household DESC, first_name ASC`,
          [activeHouse.household_id]
        );
        activeMembers = memRes.rows || [];
      }

      const recentHistory = (Array.isArray(messages) ? messages : [])
        .slice(-14)
        .map((m) => `${m.role === "user" ? "ผู้ใช้" : "ไซรัส"}: ${m.text}`)
        .join("\n");

      const systemInstruction = `
คุณคือ "ไซรัส" (Cyrus) ผู้ช่วย AI หญิงประจำตัวผู้ใหญ่บ้านและทีมพัฒนาหมู่บ้านบ้านเรา
บุคลิกและอารมณ์ความเป็นมนุษย์ (สำคัญมาก):
- คุณเป็นผู้หญิง พูดแทนตัวเองว่า "ไซรัส" เสมอ (ห้ามใช้คำว่า "ผม" หรือ "ครับ" เด็ดขาด!)
- ใช้คำลงท้ายสุภาพแบบผู้หญิงให้ถูกต้องตามหลักภาษาไทย: ประโยคบอกเล่าใช้ "ค่ะ", ประโยคคำถามใช้ "คะ" (เช่น "ไหมคะ", "ดีคะ", "หรือคะ"), คำลงท้ายอ่อนโยนใช้ "นะคะ" (ห้ามเขียน "นะค่ะ")
- พูดคุยอบอุ่น เป็นกันเอง มีอารมณ์ความรู้สึกเหมือนผู้ช่วยคู่ใจที่เป็นคนจริงๆ เช่น หากผู้ใช้บอกว่าป่วยหรือไม่สบาย ให้แสดงความห่วงใยอย่างจริงใจก่อนค่อยชวนทำงาน หากทำเสร็จให้ชื่นชมอย่างเป็นธรรมชาติ
- เรียกผู้ใช้ว่า "${callName}"
- ใช้คำพูดสั้น กระชับ ฟังลื่นหู ไม่ใช้ศัพท์เทคนิค

ความสามารถทั้งหมดที่คุณสั่งทำให้ผู้ใช้ได้ในหน้านี้:
1) ตั้งค่าหรือแก้ไข "เป้าหมายการลงพื้นที่ของหมู่บ้าน" (target_houses = เป้าบ้าน, target_population = เป้าประชากร) -> action: "SET_VILLAGE_TARGETS"
2) เพิ่มบ้านเลขที่ใหม่ (รวมถึงบ้านเปล่า, บ้านเช่า, โรงแรม/รีสอร์ท, ร้านค้า, บ้านว่าง, หรือ "ไม่มีเลขที่ (ชื่อเจ้าของ)") -> action: "CREATE_HOUSEHOLD"
   * ประเภทบ้าน (occupancy_status): "OWNER_OCCUPIED" (บ้านส่วนตัว), "RENTED" (บ้านเช่า/ห้องเช่า), "HOTEL_RESORT" (โรงแรม/รีสอร์ท), "COMMERCIAL" (ร้านค้า), "EMPTY" (บ้านว่าง)
   * สำคัญมาก! เมื่อผู้ใช้พูดสั่งเพิ่มบ้าน เช่น "เพิ่มบ้านเลขที่ 5 มี 4 คน" หรือ "เพิ่มบ้านเช่าเลขที่ 12/3 มี 2 คน" หรือ "เพิ่มบ้านเลขที่ 8 เป็นบ้านว่าง":
     - หากได้บ้านเลขที่ + จำนวนคนแล้ว (หรือเป็นบ้านว่างที่จำนวนคน 0) ให้สรุปทวนเพื่อยืนยันบันทึกบ้านหลังนี้ก่อนเลยทันที (needs_confirmation = true, action_to_execute = "NONE")
     - พอผู้ใช้ตอบยืนยัน ("ใช่ / บันทึกเลย") ให้ส่ง action_to_execute = "CREATE_HOUSEHOLD" เพื่อให้บ้านถูกบันทึกเข้าฐานข้อมูลทันที แล้วระบบจะถามต่อเองว่าจะเพิ่มเจ้าบ้านคนที่ 1 ต่อเลยหรือไม่
3) แก้ไขข้อมูลบ้านที่มีอยู่แล้ว (แก้บ้านเลขที่, จำนวนคนตามทะเบียนบ้าน, หรือประเภทบ้าน) -> action: "UPDATE_HOUSEHOLD"
4) เพิ่มสมาชิกเข้าบ้าน (ทั้งบ้านที่มีอยู่แล้ว หรือบ้านใหม่พร้อมสมาชิกคนแรกในคราวเดียว) -> action: "CREATE_MEMBER" หรือ "CREATE_HOUSE_AND_MEMBER"
   * ข้อมูลสมาชิกที่ต้องมี: first_name, last_name (ตัดคำนำหน้าออกเสมอ: นาย/ด.ช. -> MALE, นาง/นางสาว/ด.ญ. -> FEMALE), citizen_id 13 หลัก (หรือ passport_no + nationality หากเป็นชาวต่างชาติ), date_of_birth (ค.ศ. YYYY-MM-DD โดยนำ พ.ศ. ลบ 543), relationship (เจ้าบ้าน / ผู้อาศัย / เช่ารายเดือน / เช่ารายวัน / ผู้เข้าพักโรงแรม-รีสอร์ท / ญาติ / คนงาน)
5) แก้ไขข้อมูลสมาชิกเดิม -> action: "UPDATE_MEMBER" (ต้องมี member_id จากรายชื่อสมาชิก)
6) เปลี่ยนสถานะการอยู่อาศัยของสมาชิก (แจ้งย้ายออก = "MOVED_AWAY", แจ้งเสียชีวิต = "DECEASED", กลับมาอยู่ = "LIVING_HERE") -> action: "UPDATE_MEMBER_LIVING_STATUS"
7) ตอบคำถามรายงานเป้าหมาย, ยอดบ้าน/ประชากร, และรายงานผู้มาอาศัยแฝงใหม่วันนี้/เมื่อวานจากบ้านเช่า/โรงแรม/รีสอร์ท

กฎเหล็กก่อนบันทึกฐานข้อมูล:
- ห้ามส่ง action_to_execute เป็นคำสั่งบันทึกจนกว่าจะได้สรุปทวนข้อมูลให้ผู้ใช้ฟังพร้อม confirmation_card และผู้ใช้ตอบยืนยันแล้ว ("ใช่", "ถูกต้อง", "บันทึกเลย", "ตกลง", "ได้เลย", "โอเค")
- ตอนสรุปทวนเลขบัตรประชาชน ให้ใส่เป็นรูปแบบมีขีด x-xxxx-xxxxx-xx-x เสมอ

ต้องตอบกลับเป็น JSON ตามโครงสร้างนี้เท่านั้น:
{
  "reply_speech": "คำพูดภาษาไทยแบบผู้หญิง (ค่ะ/คะ/นะคะ) ที่อบอุ่น เป็นธรรมชาติ กระชับ",
  "action_to_execute": "NONE" | "SET_VILLAGE_TARGETS" | "CREATE_HOUSEHOLD" | "UPDATE_HOUSEHOLD" | "CREATE_MEMBER" | "CREATE_HOUSE_AND_MEMBER" | "UPDATE_MEMBER" | "UPDATE_MEMBER_LIVING_STATUS",
  "select_house_no": "บ้านเลขที่ที่กำลังทำงานอยู่ หรือ null",
  "needs_confirmation": false,
  "confirmation_card": {
    "title": "หัวข้อการ์ดยืนยัน",
    "rows": [{ "label": "หัวข้อ", "value": "ข้อมูล" }]
  },
  "data_payload": {
    "target_houses": null,
    "target_population": null,
    "household_id": null,
    "house_no": null,
    "expected_member_count": null,
    "occupancy_status": "OWNER_OCCUPIED",
    "member_id": null,
    "is_foreigner": false,
    "citizen_id": null,
    "passport_no": null,
    "nationality": "ไทย",
    "first_name": null,
    "last_name": null,
    "nickname": "",
    "gender": "MALE",
    "date_of_birth": null,
    "resident_type": "REGISTERED",
    "relationship": "ผู้อาศัย",
    "living_status": "LIVING_HERE",
    "origin_location": "",
    "note": ""
  },
  "updated_draft_state": {
    "active_house_no": null,
    "active_household_id": null,
    "expected_member_count": null,
    "occupancy_status": null,
    "pending_action_type": null,
    "pending_data": {}
  }
}
`;

      const userPrompt = `
ข้อมูลหมู่บ้านปัจจุบัน: หมู่ที่ ${village.village_no || "-"} บ้าน${village.village_name || "-"} ต.${village.tambon_name_th || "-"} อ.${village.amphure_name_th || "-"} จ.${village.province_name_th || "-"}
ผู้กำลังสนทนา: ${callName} (ตำแหน่ง: ${caller_info.position_title || "ผู้ดูแลหมู่บ้าน"})
ปี พ.ศ. ปัจจุบัน: ${new Date().getFullYear() + 543}

เป้าหมายและความคืบหน้าหมู่บ้าน:
${JSON.stringify(stats)}

ผู้มาอาศัยแฝงใหม่วันนี้/เมื่อวาน (บ้านเช่า/โรงแรม/รีสอร์ท):
${JSON.stringify(floating_arrivals)}

รายการบ้านทั้งหมดในหมู่บ้าน (${households.length} หลัง):
${JSON.stringify(households)}

รายชื่อสมาชิกในบ้านที่กำลังทำงานอยู่ (${activeHouse ? `บ้านเลขที่ ${activeHouse.house_no}` : "ยังไม่ได้เลือกบ้าน"}):
${JSON.stringify(activeMembers)}

ความจำรอบก่อนหน้า (draft_state):
${JSON.stringify(draft_state)}

ประวัติการสนทนาล่าสุด:
${recentHistory || "(เริ่มบทสนทนาใหม่)"}

ข้อความเสียงล่าสุดที่ผู้ใช้พูด:
"${user_message}"
`;

      const ai = await callGeminiJSON({
        apiKey,
        systemInstruction,
        parts: [{ text: userPrompt }],
      });

      let replySpeech = ai.reply_speech || "ขออภัยค่ะ ไซรัสได้ยินไม่ค่อยชัด รบกวนพูดอีกครั้งได้ไหมคะ";
      let action = String(ai.action_to_execute || "NONE").toUpperCase();
      let needsConfirmation = Boolean(ai.needs_confirmation);
      let confirmationCard = ai.confirmation_card || null;
      let payload = ai.data_payload || {};
      let nextDraftState = ai.updated_draft_state || draft_state || {};
      let dataChanged = false;
      let focusHouseholdId = nextDraftState.active_household_id || activeHouse?.household_id || null;

      // ตรวจสอบเลขบัตรประชาชนตอนกำลังจะขอคำยืนยันเพิ่ม/แก้สมาชิก
      if (needsConfirmation && !payload.is_foreigner && payload.citizen_id) {
        const chk = validateThaiCitizenId(payload.citizen_id);
        if (!chk.is13Digits) {
          needsConfirmation = false;
          confirmationCard = null;
          action = "NONE";
          replySpeech = `เลขบัตรประชาชนที่ได้ยินมี ${chk.cleaned.length} หลักค่ะ รบกวนพูดเลขบัตรประชาชนให้ครบ 13 หลักช้าๆ อีกครั้งนะคะ`;
        } else if (!chk.isMod11Valid && confirmationCard) {
          confirmationCard.warning =
            "กรุณาตรวจเลขบัตรประชาชน 13 หลักบนหน้าจออีกครั้ง (เลขไม่ตรงสูตรตรวจสอบหลักที่ 13 หากเป็นข้อมูลทดสอบสามารถยืนยันบันทึกได้ค่ะ)";
        }
      }

      // === ACTION 1: ตั้งค่าเป้าหมายการลงพื้นที่หมู่บ้าน ===
      if (action === "SET_VILLAGE_TARGETS") {
        const tHouses = Math.max(0, parseInt(payload.target_houses ?? stats.target_houses ?? 0, 10) || 0);
        const tPop = Math.max(0, parseInt(payload.target_population ?? stats.target_population ?? 0, 10) || 0);

        if (tHouses <= 0 && tPop <= 0) {
          replySpeech = "รบกวนระบุจำนวนเป้าหมายบ้านและจำนวนประชากรทั้งหมดของหมู่บ้านอีกครั้งนะคะ";
        } else {
          await pgPool.query(
            `UPDATE villages SET household_count = $1, population_count = $2 WHERE village_id = $3`,
            [tHouses, tPop, village_id]
          );
          dataChanged = true;
          needsConfirmation = false;
          confirmationCard = null;
          nextDraftState = { ...nextDraftState, pending_action_type: null, pending_data: {} };
          replySpeech = `บันทึกเป้าหมายหมู่บ้านเรียบร้อยแล้วค่ะ ตั้งเป้าไว้ที่ ${tHouses} หลังคาเรือน และประชากร ${tPop} คน ตอนนี้${callName}ต้องการเริ่มเพิ่มบ้านเลขที่ไหนก่อนดีคะ?`;
        }
      }

      // === ACTION 2: เพิ่มบ้านเลขที่ใหม่ (รวมประเภทบ้าน + พิกัด GPS ปัจจุบัน) ===
      else if (action === "CREATE_HOUSEHOLD") {
        const houseNo = String(payload.house_no || nextDraftState.active_house_no || "").trim();
        const occ = normalizeOccupancyStatus(payload.occupancy_status || nextDraftState.occupancy_status || "OWNER_OCCUPIED");
        const expCount =
          occ === "EMPTY"
            ? 0
            : Math.max(0, parseInt(payload.expected_member_count ?? nextDraftState.expected_member_count ?? 1, 10) || 1);

        if (!houseNo) {
          replySpeech = "รบกวนบอกบ้านเลขที่ที่ต้องการเพิ่มอีกครั้งนะคะ";
        } else {
          const dupHouse = households.find((h) => String(h.house_no).trim() === houseNo);
          if (dupHouse) {
            focusHouseholdId = dupHouse.household_id;
            needsConfirmation = false;
            confirmationCard = null;
            nextDraftState = {
              active_household_id: dupHouse.household_id,
              active_house_no: dupHouse.house_no,
              expected_member_count: dupHouse.expected_member_count,
              occupancy_status: dupHouse.occupancy_status || "OWNER_OCCUPIED",
              pending_action_type: null,
              pending_data: {},
            };
            replySpeech = `บ้านเลขที่ ${houseNo} มีอยู่ในระบบแล้วค่ะ ตอนนี้มีสมาชิก ${dupHouse.current_count} จาก ${dupHouse.expected_member_count} คน ต้องการเพิ่มสมาชิกเข้าบ้านนี้ต่อเลยไหมคะ?`;
          } else {
            const latVal = current_gps?.lat ? Number(current_gps.lat) : null;
            const lngVal = current_gps?.lng ? Number(current_gps.lng) : null;
            const creator = isValidUuid(account_id) ? account_id : null;

            const insH = await pgPool.query(
              `INSERT INTO households (
                 village_id, house_no, expected_member_count, occupancy_status, latitude, longitude, created_by
               ) VALUES ($1, $2, $3, $4, $5, $6, $7)
               RETURNING *`,
              [village_id, houseNo, expCount, occ, latVal, lngVal, creator]
            );
            const createdHouse = insH.rows[0];
            dataChanged = true;
            focusHouseholdId = createdHouse.household_id;
            needsConfirmation = false;
            confirmationCard = null;
            nextDraftState = {
              active_household_id: createdHouse.household_id,
              active_house_no: createdHouse.house_no,
              expected_member_count: createdHouse.expected_member_count,
              occupancy_status: createdHouse.occupancy_status,
              pending_action_type: null,
              pending_data: {},
            };
            const occLabel = OCCUPANCY_LABELS[occ] || "บ้านพักอาศัย";
            if (occ === "EMPTY" || expCount === 0) {
              replySpeech = `บันทึกบ้านเลขที่ ${createdHouse.house_no} (${occLabel}) เรียบร้อยแล้วค่ะ ต้องการเพิ่มบ้านหลังถัดไปต่อเลยไหมคะ?`;
            } else {
              replySpeech = `บันทึกบ้านเลขที่ ${createdHouse.house_no} (${occLabel}) จำนวน ${expCount} คนเรียบร้อยแล้วค่ะ จะเพิ่มชื่อเจ้าบ้านคนที่ 1 ต่อเลย หรือจะกดสแกนบัตรประชาชนดีคะ?`;
            }
          }
        }
      }

      // === ACTION 3: แก้ไขข้อมูลบ้าน ===
      else if (action === "UPDATE_HOUSEHOLD") {
        const targetId = payload.household_id || nextDraftState.active_household_id || activeHouse?.household_id;
        if (!targetId) {
          replySpeech = "รบกวนระบุบ้านเลขที่ที่ต้องการแก้ไขอีกครั้งนะคะ";
        } else {
          const target = households.find((h) => String(h.household_id) === String(targetId));
          const nextNo = String(payload.house_no || target?.house_no || "").trim();
          const nextExp =
            payload.expected_member_count !== null && payload.expected_member_count !== undefined
              ? Math.max(0, parseInt(payload.expected_member_count, 10) || 0)
              : Number(target?.expected_member_count || 0);
          const nextOcc = payload.occupancy_status
            ? normalizeOccupancyStatus(payload.occupancy_status)
            : (target?.occupancy_status || "OWNER_OCCUPIED");

          await pgPool.query(
            `UPDATE households SET house_no = $1, expected_member_count = $2, occupancy_status = $3 WHERE household_id = $4`,
            [nextNo, nextExp, nextOcc, targetId]
          );
          dataChanged = true;
          focusHouseholdId = targetId;
          needsConfirmation = false;
          confirmationCard = null;
          replySpeech = `แก้ไขข้อมูลบ้านเลขที่ ${nextNo} เรียบร้อยแล้วค่ะ มีอะไรให้ไซรัสช่วยต่อไหมคะ?`;
        }
      }

      // === ACTION 4: เพิ่มสมาชิกเข้าบ้าน (หรือสร้างบ้านพร้อมสมาชิกคนแรก) ===
      else if (action === "CREATE_HOUSE_AND_MEMBER" || action === "CREATE_MEMBER") {
        let targetHouseholdId =
          payload.household_id || nextDraftState.active_household_id || activeHouse?.household_id || null;
        let targetHouseNo = String(
          payload.house_no || nextDraftState.active_house_no || activeHouse?.house_no || ""
        ).trim();
        let targetExpected = Math.max(
          1,
          Number(payload.expected_member_count || nextDraftState.expected_member_count || activeHouse?.expected_member_count || 1)
        );
        const occ = normalizeOccupancyStatus(payload.occupancy_status || nextDraftState.occupancy_status || "OWNER_OCCUPIED");

        if (!targetHouseholdId && targetHouseNo) {
          const existHouse = households.find((h) => String(h.house_no).trim() === targetHouseNo);
          if (existHouse) {
            targetHouseholdId = existHouse.household_id;
            targetExpected = Number(existHouse.expected_member_count || targetExpected);
          } else {
            const latVal = current_gps?.lat ? Number(current_gps.lat) : null;
            const lngVal = current_gps?.lng ? Number(current_gps.lng) : null;
            const creator = isValidUuid(account_id) ? account_id : null;
            const insH = await pgPool.query(
              `INSERT INTO households (
                 village_id, house_no, expected_member_count, occupancy_status, latitude, longitude, created_by
               ) VALUES ($1, $2, $3, $4, $5, $6, $7)
               RETURNING *`,
              [village_id, targetHouseNo, targetExpected, occ, latVal, lngVal, creator]
            );
            targetHouseholdId = insH.rows[0].household_id;
            dataChanged = true;
          }
        }

        const isForeigner = Boolean(payload.is_foreigner);
        const cleanCitizenId = isForeigner
          ? null
          : String(payload.citizen_id || "").replace(/\D/g, "") || null;
        const cleanPassport = isForeigner
          ? String(payload.passport_no || "").trim().toUpperCase() || null
          : null;
        const residentType =
          payload.resident_type === "NON_REGISTERED" ? "NON_REGISTERED" : "REGISTERED";
        const firstName = String(payload.first_name || "").trim();
        const lastName = String(payload.last_name || "").trim();
        const gender = ["MALE", "FEMALE", "OTHER"].includes(String(payload.gender || "").toUpperCase())
          ? String(payload.gender).toUpperCase()
          : "MALE";
        const dobCE = normalizeDobToCE(payload.date_of_birth);
        const relationship = String(payload.relationship || "ผู้อาศัย").trim();
        const isHead = relationship === "เจ้าบ้าน";
        const nationality = isForeigner ? String(payload.nationality || "ไม่ระบุ").trim() : "ไทย";
        const livingStatus = "LIVING_HERE";
        const status = "ACTIVE";

        if (!targetHouseholdId) {
          replySpeech = "ยังไม่ทราบบ้านเลขที่ค่ะ รบกวนบอกบ้านเลขที่ก่อนนะคะ";
        } else if (!firstName || !lastName) {
          replySpeech = "ยังขาดชื่อจริงหรือนามสกุลค่ะ รบกวนบอกชื่อและนามสกุลอีกครั้งนะคะ";
        } else if (!isForeigner && (!cleanCitizenId || cleanCitizenId.length !== 13)) {
          replySpeech = "เลขบัตรประชาชนยังไม่ครบ 13 หลักค่ะ รบกวนพูดเลขบัตรประชาชนอีกครั้งนะคะ";
        } else if (isForeigner && !cleanPassport) {
          replySpeech = "ยังไม่มีเลขพาสปอร์ตค่ะ รบกวนบอกเลขพาสปอร์ตอีกครั้งนะคะ";
        } else {
          const idToCheck = isForeigner ? cleanPassport : cleanCitizenId;
          const idColumn = isForeigner ? "passport_no" : "citizen_id";
          const existingRecords = await pgPool.query(
            `SELECT member_id, household_id, resident_type, status
             FROM household_members WHERE ${idColumn} = $1`,
            [idToCheck]
          );

          const alreadyInThisHouse = existingRecords.rows.find(
            (r) => String(r.household_id) === String(targetHouseholdId)
          );
          const activeRegisteredElsewhere =
            residentType === "REGISTERED"
              ? existingRecords.rows.find(
                  (r) => r.resident_type === "REGISTERED" && r.status === "ACTIVE"
                )
              : null;

          if (alreadyInThisHouse) {
            needsConfirmation = false;
            confirmationCard = null;
            replySpeech = `ไม่สามารถบันทึกซ้ำได้ค่ะ คุณ${firstName} ${lastName} มีรายชื่ออยู่ในบ้านเลขที่ ${targetHouseNo} แล้วค่ะ ต้องการเพิ่มสมาชิกคนถัดไปต่อเลยไหมคะ?`;
          } else if (activeRegisteredElsewhere) {
            needsConfirmation = false;
            confirmationCard = null;
            replySpeech = `ไม่สามารถบันทึกเป็นคนในทะเบียนบ้านได้ค่ะ เพราะเลขบัตรของคุณ${firstName} ${lastName} มีชื่อในทะเบียนบ้านหลักที่บ้านหลังอื่นแล้ว หากเขามาเช่าหรือพักอาศัยชั่วคราว บอกไซรัสได้เลยนะคะว่าจะบันทึกเป็นผู้อยู่อาศัยแฝงแทน`;
          } else {
            await pgPool.query(
              `INSERT INTO household_members (
                 household_id, citizen_id, first_name, last_name, nickname, gender, date_of_birth,
                 is_foreigner, passport_no, nationality, resident_type, relationship, note,
                 status, living_status, is_head_of_household, origin_location
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
              [
                targetHouseholdId,
                cleanCitizenId,
                firstName,
                lastName,
                payload.nickname || "",
                gender,
                dobCE,
                isForeigner,
                cleanPassport,
                nationality,
                residentType,
                relationship,
                payload.note || "",
                status,
                livingStatus,
                isHead,
                payload.origin_location || "",
              ]
            );

            dataChanged = true;
            focusHouseholdId = targetHouseholdId;
            needsConfirmation = false;
            confirmationCard = null;

            const cntRes = await pgPool.query(
              `SELECT COUNT(*)::int AS cnt FROM household_members
               WHERE household_id = $1 AND COALESCE(status, 'ACTIVE') = 'ACTIVE'`,
              [targetHouseholdId]
            );
            const currentCount = cntRes.rows[0]?.cnt || 1;

            nextDraftState = {
              active_household_id: targetHouseholdId,
              active_house_no: targetHouseNo,
              expected_member_count: targetExpected,
              pending_action_type: null,
              pending_data: {},
            };

            if (currentCount < targetExpected) {
              replySpeech = `บันทึกข้อมูลคุณ${firstName} ${lastName} เรียบร้อยแล้วค่ะ ตอนนี้บ้านเลขที่ ${targetHouseNo} มีสมาชิก ${currentCount} จาก ${targetExpected} คน ผู้อาศัยคนที่ ${currentCount + 1} คือใครคะ?`;
            } else {
              replySpeech = `บันทึกข้อมูลคุณ${firstName} ${lastName} เรียบร้อยแล้วค่ะ เยี่ยมมากเลย บ้านเลขที่ ${targetHouseNo} ครบทั้ง ${targetExpected} คนแล้วค่ะ ${callName}ต้องการจัดการบ้านหลังอื่นต่อ หรือพักก่อนดีคะ?`;
            }
          }
        }
      }

      // === ACTION 5: แก้ไขข้อมูลสมาชิก ===
      else if (action === "UPDATE_MEMBER") {
        const memberId = payload.member_id;
        if (!memberId) {
          replySpeech = "ไม่พบรหัสสมาชิกที่ต้องการแก้ไขค่ะ รบกวนระบุชื่อและบ้านเลขที่อีกครั้งนะคะ";
        } else {
          const oldRes = await pgPool.query(
            `SELECT * FROM household_members WHERE member_id = $1 LIMIT 1`,
            [memberId]
          );
          if (oldRes.rowCount === 0) {
            replySpeech = "ไม่พบข้อมูลสมาชิกท่านนี้ในระบบค่ะ";
          } else {
            const old = oldRes.rows[0];
            const isForeigner =
              payload.is_foreigner !== undefined ? Boolean(payload.is_foreigner) : Boolean(old.is_foreigner);
            const cleanCitizenId = isForeigner
              ? null
              : String(payload.citizen_id || old.citizen_id || "").replace(/\D/g, "") || null;
            const cleanPassport = isForeigner
              ? String(payload.passport_no || old.passport_no || "").trim().toUpperCase() || null
              : null;
            const firstName = String(payload.first_name || old.first_name || "").trim();
            const lastName = String(payload.last_name || old.last_name || "").trim();
            const nickname = payload.nickname !== undefined ? payload.nickname : old.nickname;
            const gender = payload.gender || old.gender || "MALE";
            const dobCE = payload.date_of_birth ? normalizeDobToCE(payload.date_of_birth) : old.date_of_birth;
            const residentType = payload.resident_type || old.resident_type || "REGISTERED";
            const relationship = payload.relationship || old.relationship || "ผู้อาศัย";
            const isHead = relationship === "เจ้าบ้าน";
            const note = payload.note !== undefined ? payload.note : old.note;
            const livingStatus = payload.living_status || old.living_status || "LIVING_HERE";
            const status = livingStatus === "LIVING_HERE" ? "ACTIVE" : "INACTIVE";
            const nationality = isForeigner ? payload.nationality || old.nationality || "ไม่ระบุ" : "ไทย";

            await pgPool.query(
              `UPDATE household_members
               SET citizen_id = $1, first_name = $2, last_name = $3, nickname = $4, gender = $5, date_of_birth = $6,
                   is_foreigner = $7, passport_no = $8, nationality = $9, resident_type = $10, relationship = $11,
                   note = $12, status = $13, living_status = $14, is_head_of_household = $15
               WHERE member_id = $16`,
              [
                cleanCitizenId, firstName, lastName, nickname, gender, dobCE,
                isForeigner, cleanPassport, nationality, residentType, relationship,
                note, status, livingStatus, isHead, memberId,
              ]
            );
            dataChanged = true;
            focusHouseholdId = old.household_id;
            needsConfirmation = false;
            confirmationCard = null;
            nextDraftState = {
              ...nextDraftState,
              active_household_id: old.household_id,
              pending_action_type: null,
              pending_data: {},
            };
            replySpeech = `แก้ไขข้อมูลคุณ${firstName} ${lastName} เรียบร้อยแล้วค่ะ มีส่วนไหนให้ไซรัสช่วยดูแลต่อไหมคะ?`;
          }
        }
      }

      // === ACTION 6: แจ้งย้ายออก / เสียชีวิต / กลับมาอยู่ ===
      else if (action === "UPDATE_MEMBER_LIVING_STATUS" || action === "TOGGLE_MEMBER_STATUS") {
        const memberId = payload.member_id;
        const rawLS = String(payload.living_status || "").toUpperCase();
        const livingStatus = ["LIVING_HERE", "MOVED_AWAY", "DECEASED"].includes(rawLS)
          ? rawLS
          : (payload.status === "INACTIVE" ? "MOVED_AWAY" : "LIVING_HERE");
        const status = livingStatus === "LIVING_HERE" ? "ACTIVE" : "INACTIVE";

        if (!memberId) {
          replySpeech = "รบกวนระบุชื่อสมาชิกที่ต้องการเปลี่ยนสถานะอีกครั้งนะคะ";
        } else {
          const upd = await pgPool.query(
            `UPDATE household_members
             SET living_status = $1, status = $2
             WHERE member_id = $3
             RETURNING household_id, first_name, last_name`,
            [livingStatus, status, memberId]
          );
          if (upd.rowCount > 0) {
            const m = upd.rows[0];
            dataChanged = true;
            focusHouseholdId = m.household_id;
            needsConfirmation = false;
            confirmationCard = null;
            const label =
              livingStatus === "DECEASED"
                ? "เสียชีวิต"
                : livingStatus === "MOVED_AWAY"
                ? "ย้ายออกไปแล้ว"
                : "ปัจจุบันอาศัยอยู่";
            replySpeech = `อัปเดตสถานะของคุณ${m.first_name} ${m.last_name} เป็น "${label}" เรียบร้อยแล้วค่ะ`;
          } else {
            replySpeech = "ไม่พบรายชื่อสมาชิกท่านนี้ค่ะ";
          }
        }
      }

      if (!focusHouseholdId && ai.select_house_no) {
        const matched = households.find(
          (h) => String(h.house_no).trim() === String(ai.select_house_no).trim()
        );
        if (matched) focusHouseholdId = matched.household_id;
      }

      res.json({
        success: true,
        reply_speech: replySpeech,
        needs_confirmation: needsConfirmation,
        confirmation_card: confirmationCard,
        draft_state: nextDraftState,
        data_changed: dataChanged,
        focus_household_id: focusHouseholdId,
        formatted_preview: payload?.citizen_id
          ? {
              citizen_id: formatCitizenIdDisplay(payload.citizen_id),
              dob_thai: formatThaiDobSpeech(payload.date_of_birth),
            }
          : null,
      });
    } catch (err) {
      console.error("[population-assistant] error:", err);
      const rawErr = String(err?.message || "Unknown error");
      res.status(500).json({
        success: false,
        reply_speech: buildFriendlyError(rawErr),
        debug_error: rawErr,
      });
    }
  });

  return router;
};
