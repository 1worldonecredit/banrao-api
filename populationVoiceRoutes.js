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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ฟังก์ชันยิง HTTPS มาตรฐานของ Node.js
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

// ค้นหาเฉพาะโมเดล Flash สำหรับคุยข้อความและอ่านภาพ (กรองโมเดล TTS / Image / Audio ทิ้ง)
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
      .sort((a, b) => {
        // ให้สิทธิ์รุ่นใหม่ (gemini-3) ขึ้นก่อนเสมอ
        const aNew = /gemini-3/i.test(a) ? 0 : 1;
        const bNew = /gemini-3/i.test(b) ? 0 : 1;
        return aNew - bNew;
      })
      .slice(0, 6);
  } catch {
    return [];
  }
}

// ตรวจสอบเลขบัตรประชาชนไทย 13 หลัก (เช็กความยาว + สูตร Mod 11)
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

// แปลงวันเกิดให้เป็น ค.ศ. YYYY-MM-DD เสมอ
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

// เรียก Gemini API พร้อมสลับรุ่นใหม่ + ลองใหม่อัตโนมัติเมื่อเจอ 503 (คิวแน่นชั่วคราว)
async function callGeminiJSON({ apiKey, systemInstruction, parts }) {
  const cleanKey = String(apiKey || "").trim();
  let modelsToTry = [...new Set(PREFERRED_MODELS.filter(Boolean))];
  let lastError = null;
  let triedDiscovery = false;

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];

    // ลองซ้ำได้สูงสุด 2 รอบต่อโมเดลเฉพาะกรณีเจอ 503 (High Demand ชั่วคราว)
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const requestBody = {
          contents: [{ role: "user", parts }],
          generationConfig: {
            temperature: 0.15,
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

          // ถ้าคิวแน่นชั่วคราว (503) ให้รอ 1.5 วินาทีแล้วลองอีกรอบ ก่อนสลับไปโมเดลถัดไป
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
    return "รหัส GEMINI_API_KEY ใน Railway ไม่ถูกต้องหรือถูกระงับครับ กรุณากด Create API key ใหม่ใน Google AI Studio แล้วนำไปเปลี่ยนใน Railway ครับ";
  }
  if (/\[503\]|high demand|overloaded|UNAVAILABLE/i.test(rawErr)) {
    return "ตอนนี้เซิร์ฟเวอร์ AI มีผู้ใช้งานพร้อมกันเยอะชั่วคราวครับ รบกวนพูดตอบประโยคเมื่อสักครู่อีกครั้งนะครับ";
  }
  if (/\[429\]|quota|RESOURCE_EXHAUSTED/i.test(rawErr)) {
    return "โควต้าการใช้งาน Gemini API เต็มชั่วคราวครับ กรุณารอสัก 1 นาทีแล้วลองใหม่อีกครั้งนะครับ";
  }
  if (/\[404\]|not found/i.test(rawErr)) {
    return "ไม่พบชื่อโมเดล Gemini ที่เรียกใช้งานครับ";
  }
  return "ขออภัยครับ ระบบเชื่อมต่อผู้ช่วย AI ขัดข้องชั่วคราว ลองพูดใหม่อีกครั้งนะครับ";
}


module.exports = function createPopulationVoiceRoutes(pgPool) {
  const router = express.Router();

  // รองรับรูปภาพสแกนบัตรประชาชนขนาดใหญ่
  router.use(express.json({ limit: "15mb" }));

  // ==========================================
  // 0. ลิงก์ทดสอบสถานะ GEMINI_API_KEY (เปิดในเบราว์เซอร์เช็กได้ทันที: /api/ai/health)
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
        .filter((n) => /flash/i.test(n))
        .slice(0, 6);

      res.json({
        success: true,
        has_key: true,
        key_tail: apiKey.slice(-4),
        available_flash_models: flashModels,
        message: "เชื่อมต่อ Gemini API สำเร็จพร้อมใช้งานทั้งโหมดเสียงและโหมดสแกนบัตร!",
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        has_key: true,
        error: err.message,
      });
    }
  });

  // ==========================================
  // 1. โหมดสแกนบัตรประชาชน / พาสปอร์ต ด้วย AI Vision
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
   - citizen_id: ดึงตัวเลข 13 หลักล้วนๆ ไม่มีขีด ไม่มีช่องว่าง
   - แยกคำนำหน้าชื่อ (นาย / นาง / นางสาว / ด.ช. / ด.ญ. / เด็กชาย / เด็กหญิง) ออกจาก first_name เสมอ!
     * "นาย" หรือ "เด็กชาย" หรือ "ด.ช." -> gender = "MALE"
     * "นาง" หรือ "นางสาว" หรือ "เด็กหญิง" หรือ "ด.ญ." -> gender = "FEMALE"
   - first_name: ชื่อจริงภาษาไทย (ไม่มีคำนำหน้า)
   - last_name: นามสกุลภาษาไทย
   - date_of_birth: แปลงวันเกิดเป็น ค.ศ. รูปแบบ "YYYY-MM-DD" เสมอ (หากบนบัตรเป็น พ.ศ. เช่น 12 ม.ค. 2515 ให้ลบ 543 -> "1972-01-12")
   - house_no: ดึงเฉพาะ "บ้านเลขที่" จากบรรทัดที่อยู่บนบัตร (เช่น "25/3 หมู่ที่ 17 ต.นายม..." -> house_no = "25/3") หากอ่านไม่ชัดให้เป็น ""
   - address_full: ข้อความที่อยู่ทั้งหมดที่อ่านได้บนบัตร
   - nationality: "ไทย"
3. กรณีพาสปอร์ต / ชาวต่างชาติ:
   - is_foreigner = true
   - passport_no: เลขพาสปอร์ตตัวพิมพ์ใหญ่ทั้งหมด
   - nationality: ชื่อสัญชาติภาษาไทย (เช่น "เมียนมา", "ลาว", "กัมพูชา", "จีน")
   - first_name, last_name, gender ("MALE" หรือ "FEMALE"), date_of_birth ("YYYY-MM-DD")
4. หากภาพไม่ชัดหรือไม่ใช่บัตรประจำตัว ให้ตั้ง readable = false และอธิบายเหตุผลสั้นๆ ใน unreadable_reason

ตอบกลับเป็น JSON เท่านั้นตามโครงสร้างนี้:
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
          {
            inlineData: {
              mimeType: detectedMime,
              data: cleanBase64,
            },
          },
        ],
      });

      if (ai.readable === false) {
        return res.status(400).json({
          success: false,
          message: ai.unreadable_reason || "ภาพไม่ชัดหรือไม่พบบัตรประชาชน กรุณาถ่ายใหม่อีกครั้งให้สว่างและเห็นตัวอักษรชัดเจนครับ",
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

      // จับคู่บ้านเลขที่บนบัตรกับบ้านที่มีอยู่ในหมู่บ้านนี้โดยอัตโนมัติ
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
        if (hRes.rowCount > 0) {
          matchedHousehold = hRes.rows[0];
        }
      }

      // เช็กล่วงหน้าว่าเลขบัตรนี้เคยมีในฐานข้อมูลแล้วหรือยัง
      let duplicateMember = null;
      const idToCheck = isForeigner ? cleanPassport : cleanCitizenId;
      if (idToCheck) {
        const idCol = isForeigner ? "passport_no" : "citizen_id";
        const dupRes = await pgPool.query(
          `SELECT m.member_id, m.household_id, m.first_name, m.last_name, m.resident_type, m.status,
                  h.house_no
           FROM household_members m
           LEFT JOIN households h ON h.household_id = m.household_id
           WHERE m.${idCol} = $1
           LIMIT 1`,
          [idToCheck]
        );
        if (dupRes.rowCount > 0) {
          duplicateMember = dupRes.rows[0];
        }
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
  // 2. โหมดสนทนาด้วยเสียง (Voice AI) สำหรับหน้าจัดการประชากร
  // ==========================================
  router.post("/ai/population-assistant", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        reply_speech: "ระบบยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Railway (banrao-api) ครับ",
        debug_error: "Missing GEMINI_API_KEY",
      });
    }

    const {
      village_id,
      user_name = "ผู้ใช้งาน",
      village_context = {},
      user_message = "",
      messages = [],
      draft_state = {},
    } = req.body || {};

    if (!village_id) {
      return res.status(400).json({
        success: false,
        reply_speech: "ไม่พบรหัสหมู่บ้านของบัญชีนี้ครับ กรุณารีเฟรชหน้าแล้วลองใหม่นะครับ",
      });
    }

    try {
      const houseRes = await pgPool.query(
        `SELECT h.household_id, h.house_no, h.expected_member_count,
                (SELECT COUNT(*)::int FROM household_members m WHERE m.household_id = h.household_id) AS current_count
         FROM households h
         WHERE h.village_id = $1
         ORDER BY h.house_no ASC`,
        [village_id]
      );
      const households = houseRes.rows || [];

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
                  resident_type, relationship, status, note
           FROM household_members
           WHERE household_id = $1
           ORDER BY status DESC, first_name ASC`,
          [activeHouse.household_id]
        );
        activeMembers = memRes.rows || [];
      }

      const recentHistory = (Array.isArray(messages) ? messages : [])
        .slice(-14)
        .map((m) => `${m.role === "user" ? "ผู้ใช้" : "ผู้ช่วย"}: ${m.text}`)
        .join("\n");

      const systemInstruction = `
คุณคือ "ผู้ช่วยบ้านเรา" ผู้ช่วยสนทนาด้วยเสียงภาษาไทยสำหรับหน้าจัดการข้อมูลทะเบียนประชากรของหมู่บ้าน
บุคลิก: พูดคุยเป็นธรรมชาติ สุภาพ อบอุ่น เข้าใจง่ายเหมือนเลขาส่วนตัว ใช้คำลงท้าย "ครับ" สั้นกระชับเพื่อให้ฟังง่าย

หน้าที่ของคุณคือคุยโต้ตอบกับผู้ใช้เพื่อ:
1) เพิ่มบ้านเลขที่ใหม่ และจำนวนคนตามทะเบียนบ้าน (หรือบ้าน "ไม่มีเลขที่ (ชื่อเจ้าของบ้าน)")
2) เพิ่มสมาชิกเข้าบ้าน (ทั้งบ้านใหม่ที่กำลังสร้าง และบ้านที่มีอยู่แล้วในระบบ)
3) แก้ไขข้อมูลสมาชิก หรือเปลี่ยนสถานะสมาชิก (ACTIVE / INACTIVE)
4) ตอบคำถามเกี่ยวกับข้อมูลบ้านและสมาชิกที่มีอยู่ในหมู่บ้าน

กติกาการเก็บข้อมูลสมาชิก:
- หากผู้ใช้บอกว่า "เพิ่มบ้านเลขที่ 4 มีประชากร 4 คน":
  ให้เก็บ active_house_no = "4" และ expected_member_count = 4 ไว้ใน updated_draft_state แล้วถามชื่อ "เจ้าบ้าน" (สมาชิกคนที่ 1) ต่อทันที
- หากผู้ใช้บอกว่า "เพิ่มประชากรบ้านเลขที่ 3" (บ้านที่มีอยู่ในรายการบ้านแล้ว):
  ให้ตั้ง active_household_id และ active_house_no เป็นบ้านเลขที่ 3 ใน updated_draft_state แล้วถามชื่อ-นามสกุลของสมาชิกคนถัดไปที่จะเพิ่มทันที
- ข้อมูลที่ต้องเก็บให้ครบก่อนขอคำยืนยันบันทึกสมาชิก 1 คน:
  1. ชื่อจริง (first_name) และ นามสกุล (last_name) โดยตัดคำนำหน้าออกเสมอ (นาย/ด.ช. -> MALE, นาง/นางสาว/ด.ญ. -> FEMALE)
  2. เลขบัตรประชาชน 13 หลัก (citizen_id ตัวเลขล้วนไม่มีขีด) หรือถ้าเป็นชาวต่างชาติ (is_foreigner=true) ใช้ passport_no และ nationality
  3. วันเดือนปีเกิด (date_of_birth แปลงเป็น ค.ศ. YYYY-MM-DD เช่น 12 มกราคม 2515 -> "1972-01-12" โดยนำ พ.ศ. ลบ 543)
  4. สถานะในบ้าน (relationship): คนแรกของบ้านใหม่มักเป็น "เจ้าบ้าน" คนถัดไปเป็น "ผู้อาศัย"
- ถามทีละ 1-2 คำถามสั้นๆ แบบธรรมชาติ หากผู้ใช้พูดหลายอย่างพร้อมกันให้เก็บทั้งหมดไว้แล้วถามเฉพาะส่วนที่ยังขาด

กฎเหล็กก่อนบันทึกฐานข้อมูล:
- ห้ามสั่ง action_to_execute เป็นคำสั่งบันทึกจนกว่าจะสรุปทวนข้อมูลให้ผู้ใช้ฟัง และผู้ใช้ตอบยืนยันแล้ว (เช่น "ใช่", "ถูกต้อง", "บันทึกเลย", "ตกลง", "ได้เลย", "โอเค")
- ตอนสรุปทวน: ตั้ง action_to_execute = "NONE", needs_confirmation = true และสร้าง confirmation_card ให้ครบชัดเจน
- เมื่อผู้ใช้ตอบยืนยันแล้ว ให้เลือก action_to_execute ที่เหมาะสม:
  "CREATE_HOUSE_AND_MEMBER" | "CREATE_MEMBER" | "CREATE_HOUSEHOLD" | "UPDATE_MEMBER" | "TOGGLE_MEMBER_STATUS"

ต้องตอบกลับเป็น JSON ตามโครงสร้างนี้เท่านั้น:
{
  "reply_speech": "คำพูดตอบกลับภาษาไทยที่สั้น กระชับ เป็นธรรมชาติ",
  "action_to_execute": "NONE" | "CREATE_HOUSEHOLD" | "CREATE_MEMBER" | "CREATE_HOUSE_AND_MEMBER" | "UPDATE_MEMBER" | "TOGGLE_MEMBER_STATUS",
  "select_house_no": "บ้านเลขที่ที่กำลังทำงานอยู่ หรือ null",
  "needs_confirmation": false,
  "confirmation_card": {
    "title": "หัวข้อการ์ดยืนยัน",
    "rows": [{ "label": "หัวข้อ", "value": "ข้อมูล" }]
  },
  "data_payload": {
    "household_id": null,
    "house_no": null,
    "expected_member_count": null,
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
    "status": "ACTIVE",
    "note": ""
  },
  "updated_draft_state": {
    "active_house_no": null,
    "active_household_id": null,
    "expected_member_count": null,
    "pending_action_type": null,
    "pending_member": {}
  }
}
`;

      const userPrompt = `
ข้อมูลหมู่บ้านปัจจุบัน: หมู่ที่ ${village_context.village_no || "-"} บ้าน${village_context.village_name || "-"} ต.${village_context.tambon_name_th || "-"} อ.${village_context.amphure_name_th || "-"} จ.${village_context.province_name_th || "-"}
ชื่อผู้ใช้งาน: ${user_name}
ปี พ.ศ. ปัจจุบัน: ${new Date().getFullYear() + 543}

รายการบ้านที่มีในฐานข้อมูลขณะนี้ (${households.length} หลัง):
${JSON.stringify(households)}

รายชื่อสมาชิกในบ้านที่กำลังทำงานอยู่ (${activeHouse ? `บ้านเลขที่ ${activeHouse.house_no}` : "ยังไม่ได้เลือกบ้าน"}):
${JSON.stringify(activeMembers)}

สถานะการจดจำรอบก่อนหน้า (draft_state):
${JSON.stringify(draft_state)}

ประวัติการสนทนาล่าสุด:
${recentHistory || "(เริ่มบทสนทนาใหม่)"}

ข้อความเสียงล่าสุดที่ผู้ใช้เพิ่งพูด:
"${user_message}"
`;

      const ai = await callGeminiJSON({
        apiKey,
        systemInstruction,
        parts: [{ text: userPrompt }],
      });

      let replySpeech = ai.reply_speech || "ขออภัยครับ ผมไม่ค่อยชัด รบกวนพูดอีกครั้งได้ไหมครับ";
      let action = String(ai.action_to_execute || "NONE").toUpperCase();
      let needsConfirmation = Boolean(ai.needs_confirmation);
      let confirmationCard = ai.confirmation_card || null;
      let payload = ai.data_payload || {};
      let nextDraftState = ai.updated_draft_state || draft_state || {};
      let dataChanged = false;
      let focusHouseholdId = nextDraftState.active_household_id || activeHouse?.household_id || null;

      if (needsConfirmation && !payload.is_foreigner && payload.citizen_id) {
        const chk = validateThaiCitizenId(payload.citizen_id);
        if (!chk.is13Digits) {
          needsConfirmation = false;
          confirmationCard = null;
          action = "NONE";
          replySpeech = `เลขบัตรประชาชนที่ได้ยินมี ${chk.cleaned.length} หลักครับ (${chk.cleaned || "ยังไม่มีตัวเลข"}) รบกวนพูดเลขบัตรประชาชนให้ครบ 13 หลักช้าๆ อีกครั้งนะครับ`;
        } else if (!chk.isMod11Valid && confirmationCard) {
          confirmationCard.warning =
            "กรุณาตรวจเลขบัตรประชาชน 13 หลักบนหน้าจออีกครั้ง (เลขไม่ตรงสูตรตรวจสอบหลักที่ 13 หากเป็นข้อมูลทดสอบสามารถยืนยันบันทึกได้ครับ)";
        }
      }

      if (action === "CREATE_HOUSEHOLD") {
        const houseNo = String(payload.house_no || nextDraftState.active_house_no || "").trim();
        const expectedCount = Math.max(1, Number(payload.expected_member_count || nextDraftState.expected_member_count || 1));
        if (!houseNo) {
          replySpeech = "รบกวนระบุบ้านเลขที่ที่ต้องการสร้างอีกครั้งนะครับ";
        } else {
          const dupHouse = households.find((h) => String(h.house_no).trim() === houseNo);
          if (dupHouse) {
            focusHouseholdId = dupHouse.household_id;
            nextDraftState = {
              ...nextDraftState,
              active_household_id: dupHouse.household_id,
              active_house_no: dupHouse.house_no,
              expected_member_count: dupHouse.expected_member_count,
              pending_action_type: null,
            };
            replySpeech = `บ้านเลขที่ ${houseNo} มีอยู่ในระบบแล้วครับ ตอนนี้มีสมาชิก ${dupHouse.current_count} จาก ${dupHouse.expected_member_count} คน ต้องการเพิ่มสมาชิกเข้าบ้านนี้ต่อเลยไหมครับ?`;
          } else {
            const insH = await pgPool.query(
              `INSERT INTO households (village_id, house_no, expected_member_count)
               VALUES ($1, $2, $3) RETURNING *`,
              [village_id, houseNo, expectedCount]
            );
            const createdHouse = insH.rows[0];
            dataChanged = true;
            focusHouseholdId = createdHouse.household_id;
            nextDraftState = {
              active_household_id: createdHouse.household_id,
              active_house_no: createdHouse.house_no,
              expected_member_count: createdHouse.expected_member_count,
              pending_action_type: null,
              pending_member: {},
            };
            needsConfirmation = false;
            confirmationCard = null;
            replySpeech = `บันทึกบ้านเลขที่ ${createdHouse.house_no} จำนวน ${expectedCount} คนเรียบร้อยแล้วครับ ต้องการเพิ่มเจ้าบ้านคนที่ 1 ต่อเลยไหมครับ?`;
          }
        }
      } else if (action === "CREATE_HOUSE_AND_MEMBER" || action === "CREATE_MEMBER") {
        let targetHouseholdId =
          payload.household_id || nextDraftState.active_household_id || activeHouse?.household_id || null;
        let targetHouseNo = String(
          payload.house_no || nextDraftState.active_house_no || activeHouse?.house_no || ""
        ).trim();
        let targetExpected = Math.max(
          1,
          Number(payload.expected_member_count || nextDraftState.expected_member_count || activeHouse?.expected_member_count || 1)
        );

        if (!targetHouseholdId && targetHouseNo) {
          const existHouse = households.find((h) => String(h.house_no).trim() === targetHouseNo);
          if (existHouse) {
            targetHouseholdId = existHouse.household_id;
            targetExpected = Number(existHouse.expected_member_count || targetExpected);
          } else {
            const insH = await pgPool.query(
              `INSERT INTO households (village_id, house_no, expected_member_count)
               VALUES ($1, $2, $3) RETURNING *`,
              [village_id, targetHouseNo, targetExpected]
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
        const nationality = isForeigner ? String(payload.nationality || "ไม่ระบุ").trim() : "ไทย";

        if (!targetHouseholdId) {
          replySpeech = "ยังไม่ทราบบ้านเลขที่ครับ รบกวนบอกบ้านเลขที่ก่อนนะครับ";
        } else if (!firstName || !lastName) {
          replySpeech = "ยังขาดชื่อจริงหรือนามสกุลครับ รบกวนบอกชื่อและนามสกุลอีกครั้งนะครับ";
        } else if (!isForeigner && (!cleanCitizenId || cleanCitizenId.length !== 13)) {
          replySpeech = "เลขบัตรประชาชนยังไม่ครบ 13 หลักครับ รบกวนพูดเลขบัตรประชาชนอีกครั้งนะครับ";
        } else if (isForeigner && !cleanPassport) {
          replySpeech = "ยังไม่มีเลขพาสปอร์ตครับ รบกวนบอกเลขพาสปอร์ตอีกครั้งนะครับ";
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
            replySpeech = `ไม่สามารถบันทึกซ้ำได้ครับ คุณ${firstName} ${lastName} มีรายชื่ออยู่ในบ้านเลขที่ ${targetHouseNo} แล้วครับ ต้องการเพิ่มสมาชิกคนถัดไปเลยไหมครับ?`;
            nextDraftState = {
              active_household_id: targetHouseholdId,
              active_house_no: targetHouseNo,
              expected_member_count: targetExpected,
              pending_action_type: null,
              pending_member: {},
            };
          } else if (activeRegisteredElsewhere) {
            needsConfirmation = false;
            confirmationCard = null;
            replySpeech = `ไม่สามารถบันทึกเป็นคนในทะเบียนบ้านได้ครับ เพราะเลขบัตรของ คุณ${firstName} ${lastName} มีชื่อในทะเบียนบ้านหลักอยู่ที่บ้านหลังอื่นแล้ว หากเขามาอาศัยชั่วคราวหรือเช่าอยู่ บอกผมได้เลยนะครับว่าจะบันทึกเป็นผู้อยู่อาศัยไม่มีชื่อในทะเบียนแทน`;
          } else {
            await pgPool.query(
              `INSERT INTO household_members (
                 household_id, citizen_id, first_name, last_name, nickname, gender, date_of_birth,
                 is_foreigner, passport_no, nationality, resident_type, relationship, note, status
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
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
                payload.status || "ACTIVE",
              ]
            );

            dataChanged = true;
            focusHouseholdId = targetHouseholdId;
            needsConfirmation = false;
            confirmationCard = null;

            const cntRes = await pgPool.query(
              `SELECT COUNT(*)::int AS cnt FROM household_members WHERE household_id = $1`,
              [targetHouseholdId]
            );
            const currentCount = cntRes.rows[0]?.cnt || 1;

            if (currentCount < targetExpected) {
              const nextNum = currentCount + 1;
              nextDraftState = {
                active_household_id: targetHouseholdId,
                active_house_no: targetHouseNo,
                expected_member_count: targetExpected,
                pending_action_type: null,
                pending_member: {},
              };
              replySpeech = `ระบบบันทึกข้อมูล คุณ${firstName} ${lastName} สำเร็จแล้วครับ ตอนนี้บ้านเลขที่ ${targetHouseNo} บันทึกแล้ว ${currentCount} จาก ${targetExpected} คน ผู้อาศัยในบ้านเลขที่ ${targetHouseNo} คนที่ ${nextNum} คือใครครับ?`;
            } else {
              nextDraftState = {
                active_household_id: targetHouseholdId,
                active_house_no: targetHouseNo,
                expected_member_count: targetExpected,
                pending_action_type: null,
                pending_member: {},
              };
              replySpeech = `ระบบบันทึกข้อมูล คุณ${firstName} ${lastName} สำเร็จแล้วครับ ตอนนี้บ้านเลขที่ ${targetHouseNo} บันทึกสมาชิกครบทั้ง ${targetExpected} คนเรียบร้อยแล้วครับ วันนี้มีลูกบ้านหรือข้อมูลที่ต้องการเพิ่มอื่นๆ หรือไม่ครับ?`;
            }
          }
        }
      } else if (action === "UPDATE_MEMBER") {
        const memberId = payload.member_id;
        if (!memberId) {
          replySpeech = "ไม่พบรหัสสมาชิกที่ต้องการแก้ไขครับ รบกวนระบุชื่อและบ้านเลขที่อีกครั้งนะครับ";
        } else {
          const oldRes = await pgPool.query(
            `SELECT * FROM household_members WHERE member_id = $1 LIMIT 1`,
            [memberId]
          );
          if (oldRes.rowCount === 0) {
            replySpeech = "ไม่พบข้อมูลสมาชิกท่านนี้ในระบบครับ";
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
            const note = payload.note !== undefined ? payload.note : old.note;
            const status = payload.status || old.status || "ACTIVE";
            const nationality = isForeigner ? payload.nationality || old.nationality || "ไม่ระบุ" : "ไทย";

            await pgPool.query(
              `UPDATE household_members
               SET citizen_id = $1, first_name = $2, last_name = $3, nickname = $4, gender = $5, date_of_birth = $6,
                   is_foreigner = $7, passport_no = $8, nationality = $9, resident_type = $10, relationship = $11, note = $12, status = $13
               WHERE member_id = $14`,
              [
                cleanCitizenId, firstName, lastName, nickname, gender, dobCE,
                isForeigner, cleanPassport, nationality, residentType, relationship, note, status, memberId,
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
              pending_member: {},
            };
            replySpeech = `แก้ไขข้อมูล คุณ${firstName} ${lastName} เรียบร้อยแล้วครับ มีข้อมูลส่วนไหนต้องการทำต่อไหมครับ?`;
          }
        }
      } else if (action === "TOGGLE_MEMBER_STATUS") {
        const memberId = payload.member_id;
        const newStatus = payload.status === "INACTIVE" ? "INACTIVE" : "ACTIVE";
        if (!memberId) {
          replySpeech = "รบกวนระบุชื่อสมาชิกที่ต้องการเปลี่ยนสถานะอีกครั้งนะครับ";
        } else {
          const upd = await pgPool.query(
            `UPDATE household_members SET status = $1 WHERE member_id = $2 RETURNING household_id, first_name, last_name`,
            [newStatus, memberId]
          );
          if (upd.rowCount > 0) {
            const m = upd.rows[0];
            dataChanged = true;
            focusHouseholdId = m.household_id;
            needsConfirmation = false;
            confirmationCard = null;
            replySpeech = `อัปเดตสถานะของ คุณ${m.first_name} ${m.last_name} เป็น${newStatus === "ACTIVE" ? "ปัจจุบันอาศัยอยู่" : "ย้ายออกหรือไปอยู่ที่อื่น"}เรียบร้อยแล้วครับ`;
          } else {
            replySpeech = "ไม่พบรายชื่อสมาชิกท่านนี้ครับ";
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
