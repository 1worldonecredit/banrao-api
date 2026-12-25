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

const DOC_TYPE_LABELS = {
  THAI_ID: "บัตรประจำตัวประชาชนไทย",
  PINK_CARD: "บัตรสีชมพู (คนซึ่งไม่มีสัญชาติไทย)",
  PASSPORT: "หนังสือเดินทาง (Passport)",
  WORK_PERMIT: "ใบอนุญาตทำงาน (Work Permit)",
  BORDER_PASS: "บัตรผ่านแดน (Border Pass)",
  CI_TD: "เอกสารรับรองบุคคล (CI / TD)",
  OTHER: "เอกสารประจำตัวอื่นๆ",
};

const STAY_CATEGORY_LABELS = {
  THAI_CITIZEN: "บุคคลสัญชาติไทย (พำนักถาวร)",
  PERMANENT_RESIDENT: "ต่างด้าวมีถิ่นที่อยู่ถาวร",
  PINK_CARD_RESIDENT: "ผู้ถือบัตรสีชมพู / แรงงานขึ้นทะเบียน",
  WORK_MOU: "แรงงานต่างด้าว MOU / ทำงาน (Non-B)",
  TOURIST: "นักท่องเที่ยว / ผ่อนผันวีซ่า",
  FAMILY: "ครอบครัว / สมรส (Non-O)",
  RETIREMENT: "พำนักระยะยาว / เกษียณอายุ",
  EDUCATION: "นักเรียน / นักศึกษา (Non-ED)",
  BORDER_PASS: "ผ่านแดนชั่วคราว (Border Pass)",
  OTHER: "ประเภทการพำนักอื่นๆ",
};

// ความหมายหลักที่ 1 ตามมาตรฐานกรมการปกครอง
const PERSON_TYPE_MAP = {
  "1": "คนไทย แจ้งเกิดภายในกำหนดเวลา (ตั้งแต่ 1 ม.ค. 2527)",
  "2": "คนไทย แจ้งเกิดเกินกำหนดเวลา (ตั้งแต่ 1 ม.ค. 2527)",
  "3": "คนไทย/ต่างด้าวมีใบสำคัญฯ มีชื่อในทะเบียนบ้านก่อน 31 พ.ค. 2527",
  "4": "คนไทย/ต่างด้าวมีใบสำคัญฯ ย้ายเข้า/ตกสำรวจหลัง 31 พ.ค. 2527",
  "5": "คนไทยที่ได้รับอนุมัติเพิ่มชื่อกรณีตกสำรวจหรือกรณีพิเศษ",
  "6": "ผู้เข้าเมืองไม่ชอบด้วยกฎหมาย / เข้าเมืองชั่วคราว (ชนกลุ่มน้อย/ผู้หนีภัย)",
  "7": "บุตรของบุคคลประเภทที่ 6 ซึ่งเกิดในประเทศไทย",
  "8": "คนต่างด้าวได้รับอนุญาตมีถิ่นที่อยู่ในไทย หรือผู้ได้รับสัญชาติไทย",
  "0": "บุคคลไม่มีสถานะทางทะเบียน (รหัสกลุ่ม 0 / บัตรสีชมพู)",
};

const THAI_PROVINCE_CODES = {
  "10": "กรุงเทพมหานคร", "11": "สมุทรปราการ", "12": "นนทบุรี", "13": "ปทุมธานี",
  "14": "พระนครศรีอยุธยา", "15": "อ่างทอง", "16": "ลพบุรี", "17": "สิงห์บุรี",
  "18": "ชัยนาท", "19": "สระบุรี", "20": "ชลบุรี", "21": "ระยอง",
  "22": "จันทบุรี", "23": "ตราด", "24": "ฉะเชิงเทรา", "25": "ปราจีนบุรี",
  "26": "นครนายก", "27": "สระแก้ว", "30": "นครราชสีมา", "31": "บุรีรัมย์",
  "32": "สุรินทร์", "33": "ศรีสะเกษ", "34": "อุบลราชธานี", "35": "ยโสธร",
  "36": "ชัยภูมิ", "37": "อำนาจเจริญ", "38": "บึงกาฬ", "39": "หนองบัวลำภู",
  "40": "ขอนแก่น", "41": "อุดรธานี", "42": "เลย", "43": "หนองคาย",
  "44": "มหาสารคาม", "45": "ร้อยเอ็ด", "46": "กาฬสินธุ์", "47": "สกลนคร",
  "48": "นครพนม", "49": "มุกดาหาร", "50": "เชียงใหม่", "51": "ลำพูน",
  "52": "ลำปาง", "53": "อุตรดิตถ์", "54": "แพร่", "55": "น่าน",
  "56": "พะเยา", "57": "เชียงราย", "58": "แม่ฮ่องสอน", "60": "นครสวรรค์",
  "61": "อุทัยธานี", "62": "กำแพงเพชร", "63": "ตาก", "64": "สุโขทัย",
  "65": "พิษณุโลก", "66": "พิจิตร", "67": "เพชรบูรณ์", "70": "ราชบุรี",
  "71": "กาญจนบุรี", "72": "สุพรรณบุรี", "73": "นครปฐม", "74": "สมุทรสาคร",
  "75": "สมุทรสงคราม", "76": "เพชรบุรี", "77": "ประจวบคีรีขันธ์", "80": "นครศรีธรรมราช",
  "81": "กระบี่", "82": "พังงา", "83": "ภูเก็ต", "84": "สุราษฎร์ธานี",
  "85": "ระนอง", "86": "ชุมพร", "90": "สงขลา", "91": "สตูล",
  "92": "ตรัง", "93": "พัทลุง", "94": "ปัตตานี", "95": "ยะลา",
  "96": "นราธิวาส",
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

function formatCitizenIdDisplay(raw) {
  const v = String(raw || "").replace(/\D/g, "");
  if (v.length !== 13) return raw || "-";
  return `${v.slice(0, 1)}-${v.slice(1, 5)}-${v.slice(5, 10)}-${v.slice(10, 12)}-${v.slice(12, 13)}`;
}

function normalizeDateToCE(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).trim().slice(0, 10);
  const match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!match) return null;
  let year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year > 2400) year -= 543;
  if (year < 1850 || year > 2150 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function formatThaiDateSpeech(dateCE) {
  const clean = normalizeDateToCE(dateCE);
  if (!clean) return "ไม่ระบุ";
  const [y, m, d] = clean.split("-").map(Number);
  return `${d} ${THAI_MONTHS[m - 1] || ""} ${y + 543}`;
}

function normalizeDocType(val, isForeigner = false, citizenId = "") {
  const v = String(val || "").toUpperCase().trim();
  if (DOC_TYPE_LABELS[v]) return v;
  const cleanId = String(citizenId || "").replace(/\D/g, "");
  if (cleanId.length === 13 && ["0", "6", "7"].includes(cleanId[0])) return "PINK_CARD";
  if (isForeigner) return "PASSPORT";
  return "THAI_ID";
}

function normalizeStayCategory(val, isForeigner = false, docType = "THAI_ID", citizenId = "") {
  const v = String(val || "").toUpperCase().trim();
  if (STAY_CATEGORY_LABELS[v]) return v;
  const cleanId = String(citizenId || "").replace(/\D/g, "");
  if (!isForeigner && docType === "THAI_ID" && (!cleanId || ["1", "2", "3", "4", "5"].includes(cleanId[0]))) {
    return "THAI_CITIZEN";
  }
  if (docType === "PINK_CARD" || ["0", "6", "7"].includes(cleanId[0])) return "PINK_CARD_RESIDENT";
  if (cleanId[0] === "8") return "PERMANENT_RESIDENT";
  if (docType === "WORK_PERMIT") return "WORK_MOU";
  if (docType === "BORDER_PASS") return "BORDER_PASS";
  return isForeigner ? "TOURIST" : "THAI_CITIZEN";
}

// คำนวณสถานะสิทธิ์การพำนัก / Overstay แบบเรียลไทม์จากวันหมดอายุสิทธิ์
function computeStayStatus(member) {
  const docType = normalizeDocType(member.doc_type, member.is_foreigner, member.citizen_id);
  const stayCat = normalizeStayCategory(
    member.stay_category,
    member.is_foreigner,
    docType,
    member.citizen_id
  );
  const cleanId = String(member.citizen_id || "").replace(/\D/g, "");
  const isPermanentThai =
    !member.is_foreigner &&
    stayCat === "THAI_CITIZEN" &&
    docType === "THAI_ID" &&
    (!cleanId || ["1", "2", "3", "4", "5"].includes(cleanId[0]));

  if (isPermanentThai) {
    return {
      code: "THAI_CITIZEN",
      label: "สัญชาติไทย",
      is_overstay: false,
      is_expiring_soon: false,
      days_remaining: null,
      days_overdue: 0,
    };
  }

  if (stayCat === "PERMANENT_RESIDENT") {
    return {
      code: "PERMANENT_RESIDENT",
      label: "ถิ่นที่อยู่ถาวร",
      is_overstay: false,
      is_expiring_soon: false,
      days_remaining: null,
      days_overdue: 0,
    };
  }

  const expiryCE = normalizeDateToCE(member.stay_permit_expiry_date);
  if (!expiryCE) {
    return {
      code: "NO_EXPIRY_DATA",
      label: "ยังไม่ระบุวันหมดสิทธิ์",
      is_overstay: false,
      is_expiring_soon: false,
      days_remaining: null,
      days_overdue: 0,
    };
  }

  const todayStr = getBangkokDateString(new Date());
  const todayMs = Date.parse(`${todayStr}T00:00:00Z`);
  const expiryMs = Date.parse(`${expiryCE}T00:00:00Z`);
  const diffDays = Math.floor((expiryMs - todayMs) / 86400000);

  if (diffDays < 0) {
    const overdue = Math.abs(diffDays);
    return {
      code: "OVERSTAY",
      label: `เกินกำหนด ${overdue} วัน (Overstay)`,
      is_overstay: true,
      is_expiring_soon: false,
      days_remaining: diffDays,
      days_overdue: overdue,
      expiry_date_ce: expiryCE,
      expiry_date_thai: formatThaiDateSpeech(expiryCE),
    };
  }

  if (diffDays <= 30) {
    return {
      code: "EXPIRING_SOON",
      label: diffDays === 0 ? "หมดสิทธิ์วันนี้" : `ใกล้หมดสิทธิ์ (อีก ${diffDays} วัน)`,
      is_overstay: false,
      is_expiring_soon: true,
      days_remaining: diffDays,
      days_overdue: 0,
      expiry_date_ce: expiryCE,
      expiry_date_thai: formatThaiDateSpeech(expiryCE),
    };
  }

  return {
    code: "VALID",
    label: `อยู่ในสิทธิ์ (เหลือ ${diffDays} วัน)`,
    is_overstay: false,
    is_expiring_soon: false,
    days_remaining: diffDays,
    days_overdue: 0,
    expiry_date_ce: expiryCE,
    expiry_date_thai: formatThaiDateSpeech(expiryCE),
  };
}

// ตรวจสอบและถอดรหัสเลข 13 หลักตามมาตรฐานกรมการปกครอง (ครอบคลุมทั้งคนไทย 1-5 และต่างด้าว/บัตรสีชมพู 0,6,7,8)
async function analyzeThaiCitizenId(pgPool, raw) {
  const cleaned = String(raw || "").replace(/\D/g, "");
  const formatted = formatCitizenIdDisplay(cleaned);
  const errors = [];

  if (cleaned.length !== 13) {
    return {
      valid: false,
      is_fake: true,
      cleaned,
      formatted,
      errors: [`เลขประจำตัว 13 หลักไม่ครบ (ตอนนี้มี ${cleaned.length} หลัก)`],
      reason: `เลขประจำตัว 13 หลักไม่ครบ (ตอนนี้มี ${cleaned.length} หลัก)`,
      breakdown: null,
    };
  }

  if (/^(\d)\1{12}$/.test(cleaned)) {
    errors.push("ตัวเลขซ้ำกันทั้ง 13 หลัก (เป็นเลขปลอม)");
  }
  if ("01234567890123456789".includes(cleaned) || "98765432109876543210".includes(cleaned)) {
    errors.push("ตัวเลขเรียงลำดับผิดปกติ (เป็นเลขปลอม)");
  }

  const g1 = cleaned.slice(0, 1);
  const provCode = cleaned.slice(1, 3);
  const ampSubCode = cleaned.slice(3, 5);
  const fullAmpCode = cleaned.slice(1, 5);
  const g3 = cleaned.slice(5, 10);
  const g4 = cleaned.slice(10, 12);
  const g5 = cleaned.slice(12, 13);

  const personTypeDesc = PERSON_TYPE_MAP[g1] || null;
  if (!personTypeDesc) {
    errors.push(`หลักที่ 1 เป็นเลข "${g1}" ไม่มีในมาตรฐานทะเบียนราษฎรไทย (ต้องเป็น 1–8 หรือ 0)`);
  }

  // กรณีรหัสกลุ่ม 0 (บัตรสีชมพู/ไม่มีสถานะ) หลักที่ 2-3 อาจเป็น 00 (รหัสเฉพาะกลุ่ม 00) หรือรหัสจังหวัดจริง
  let provinceName = THAI_PROVINCE_CODES[provCode] || null;
  let isOverseas = false;
  let isSpecialGroup0 = false;
  if (!provinceName && provCode === "99" && ampSubCode !== "00" && ampSubCode !== "99") {
    provinceName = "สถานทูต / สถานกงสุลไทยในต่างประเทศ";
    isOverseas = true;
  } else if (!provinceName && g1 === "0" && provCode === "00") {
    provinceName = "รหัสกลุ่มบุคคลไม่มีสถานะทางทะเบียน (00)";
    isSpecialGroup0 = true;
  }

  if (!provinceName) {
    errors.push(`รหัสจังหวัด "${provCode}" (หลักที่ 2–3) ไม่มีอยู่ในประเทศไทย`);
  }
  if (!isSpecialGroup0 && ampSubCode === "00") {
    errors.push(`รหัสสำนักทะเบียนอำเภอ/เขต "00" (หลักที่ 4–5) ไม่ถูกต้อง`);
  }

  let amphureName = "";
  if (provinceName && !isOverseas && !isSpecialGroup0 && ampSubCode !== "00") {
    if (pgPool) {
      try {
        const ampRes = await pgPool.query(
          `SELECT amphure_name_th FROM sys_amphures WHERE TRIM(amphure_code) = $1 LIMIT 1`,
          [fullAmpCode]
        );
        if (ampRes.rowCount > 0) amphureName = ampRes.rows[0].amphure_name_th;
      } catch {}
    }
    if (!amphureName) {
      amphureName =
        Number(ampSubCode) >= 51
          ? `สำนักทะเบียนท้องถิ่น/เทศบาล (รหัส ${ampSubCode})`
          : `สำนักทะเบียนอำเภอ/เขต (รหัส ${ampSubCode})`;
    }
  } else if (isOverseas) {
    amphureName = `สำนักทะเบียนต่างประเทศ (รหัส ${ampSubCode})`;
  } else if (isSpecialGroup0) {
    amphureName = `สำนักทะเบียนกลาง (กลุ่ม ${ampSubCode})`;
  }

  if (g3 === "00000") {
    errors.push(`เลขกลุ่ม/เล่มที่ "00000" (หลักที่ 6–10) ไม่ถูกต้องตามมาตรฐาน`);
  }

  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(cleaned[i]) * (13 - i);
  }
  const expectedCheckDigit = (11 - (sum % 11)) % 10;
  const mod11Valid = expectedCheckDigit === Number(g5);
  if (!mod11Valid) {
    errors.push(
      `เลขตรวจสอบหลักที่ 13 ไม่ตรงสูตร Mod 11 (เป็นเลขปลอมหรือพิมพ์ผิด หลักสุดท้ายตามสูตรควรเป็นเลข ${expectedCheckDigit})`
    );
  }

  const valid = errors.length === 0;
  const registryText = provinceName
    ? isOverseas || isSpecialGroup0
      ? `${provinceName} (${amphureName})`
      : `จ.${provinceName} ${amphureName}`
    : `ไม่พบรหัสจังหวัด ${provCode}`;

  const group3Label =
    g1 === "1" || g1 === "2"
      ? "เล่มที่สูติบัตร"
      : ["3", "4", "5"].includes(g1)
      ? "เลขชุดทะเบียนบ้าน (ท.ร. 14)"
      : "เลขชุดทะเบียนประวัติ (ท.ร. 38/1)";

  return {
    valid,
    is_fake: !valid,
    cleaned,
    formatted,
    citizen_type_code: g1,
    citizen_type_label: personTypeDesc || "ไม่ถูกต้องตามมาตรฐาน",
    is_non_thai_13_digit: ["0", "6", "7", "8"].includes(g1),
    errors,
    reason: valid
      ? `เลขประจำตัวถูกต้องตามมาตรฐานกรมการปกครอง (${registryText})`
      : errors.join(" และ "),
    expected_check_digit: expectedCheckDigit,
    mod11_valid: mod11Valid,
    breakdown: {
      group1: { code: g1, title: "ประเภทบุคคล", meaning: personTypeDesc || "ไม่ถูกต้อง" },
      group2: {
        code: fullAmpCode,
        province_code: provCode,
        amphure_code: ampSubCode,
        province_name: provinceName || "",
        amphure_name: amphureName,
        title: "สำนักทะเบียนที่ออกเลข",
        meaning: registryText,
      },
      group3: { code: g3, title: group3Label, meaning: `เล่ม/ชุดที่ ${g3}` },
      group4: { code: g4, title: "ลำดับที่บุคคล", meaning: `บุคคลลำดับที่ ${g4} ในเล่ม/ชุด` },
      group5: {
        code: g5,
        title: "เลขตรวจสอบ (Mod 11)",
        meaning: mod11Valid
          ? `ถูกต้องตามสูตรคำนวณ (Check Digit = ${g5})`
          : `ไม่ถูกต้อง (คำนวณได้ ${expectedCheckDigit} แต่ระบุ ${g5})`,
      },
    },
  };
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
      res.on("data", (chunk) => { chunks.push(chunk); });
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

function normalizeOccupancyStatus(val) {
  const v = String(val || "").toUpperCase().trim();
  if (["OWNER_OCCUPIED", "RENTED", "HOTEL_RESORT", "COMMERCIAL", "EMPTY"].includes(v)) return v;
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
  if (firstBrace !== -1 && lastBrace !== -1) cleaned = cleaned.slice(firstBrace, lastBrace + 1);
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
        if (/\[401\]|\[403\]|API key|API_KEY_INVALID|leaked|revoked/i.test(err.message)) throw err;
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

// เพิ่มคอลัมน์ใหม่อัตโนมัติแบบปลอดภัย (ไม่กระทบข้อมูลเดิม)
let schemaReadyPromise = null;
function ensurePopulationColumns(pgPool) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = pgPool
      .query(`
        ALTER TABLE household_members
          ADD COLUMN IF NOT EXISTS doc_type VARCHAR(40) DEFAULT 'THAI_ID',
          ADD COLUMN IF NOT EXISTS citizen_type_code VARCHAR(20),
          ADD COLUMN IF NOT EXISTS citizen_type_label VARCHAR(180),
          ADD COLUMN IF NOT EXISTS stay_category VARCHAR(50) DEFAULT 'THAI_CITIZEN',
          ADD COLUMN IF NOT EXISTS work_permit_no VARCHAR(80),
          ADD COLUMN IF NOT EXISTS stay_permit_expiry_date DATE,
          ADD COLUMN IF NOT EXISTS entry_date DATE;
      `)
      .catch((err) => {
        console.error("[ensurePopulationColumns] warning:", err.message);
      });
  }
  return schemaReadyPromise;
}

// ดึงข้อมูลสรุปหมู่บ้านครบทุกมิติ (เป้าหมาย + ยอดจริง + ผู้พักอาศัยแฝง + แจ้งเตือน Overstay / ใกล้หมดสิทธิ์)
async function fetchVillageBriefing(pgPool, villageId, accountId = null) {
  await ensurePopulationColumns(pgPool);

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
            ) AS current_count
     FROM households h
     WHERE h.village_id = $1
     ORDER BY h.house_no ASC`,
    [villageId]
  );
  const households = hRes.rows || [];

  const actualHouses = households.length;
  const actualPopulation = households.reduce((sum, h) => sum + Number(h.current_count || 0), 0);

  const incompleteHouses = households
    .map((h) => ({
      household_id: h.household_id,
      house_no: h.house_no,
      current_count: Number(h.current_count || 0),
      expected_member_count: Number(h.expected_member_count || 0),
      missing: Math.max(0, Number(h.expected_member_count || 0) - Number(h.current_count || 0)),
    }))
    .filter((h) => h.missing > 0);

  const totalMissingInHouses = incompleteHouses.reduce((s, h) => s + h.missing, 0);

  // รายงานผู้มาอาศัยแฝงใหม่ (วันนี้ / เมื่อวาน)
  const floatingRes = await pgPool.query(
    `SELECT m.member_id, m.first_name, m.last_name, m.nickname, m.relationship,
            m.resident_type, m.origin_location, m.nationality, m.is_foreigner, m.created_at,
            m.doc_type, m.stay_category, m.stay_permit_expiry_date,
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

  // ตรวจสอบชาวต่างชาติ / ผู้ถือบัตรต่างด้าวที่สิทธิ์พำนักใกล้หมดหรือ Overstay ในหมู่บ้านนี้
  const stayAlertRes = await pgPool.query(
    `SELECT m.member_id, m.first_name, m.last_name, m.nationality, m.is_foreigner,
            m.citizen_id, m.passport_no, m.work_permit_no, m.doc_type,
            m.stay_category, m.stay_permit_expiry_date,
            h.household_id, h.house_no
     FROM household_members m
     JOIN households h ON h.household_id = m.household_id
     WHERE h.village_id = $1
       AND COALESCE(m.status, 'ACTIVE') = 'ACTIVE'
       AND COALESCE(m.living_status, 'LIVING_HERE') = 'LIVING_HERE'
       AND m.stay_permit_expiry_date IS NOT NULL
     ORDER BY m.stay_permit_expiry_date ASC`,
    [villageId]
  );

  const stayAlerts = (stayAlertRes.rows || [])
    .map((r) => {
      const st = computeStayStatus(r);
      if (!st.is_overstay && !st.is_expiring_soon) return null;
      return {
        member_id: r.member_id,
        household_id: r.household_id,
        house_no: r.house_no,
        full_name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
        nationality: r.nationality || "-",
        doc_type: r.doc_type || "PASSPORT",
        doc_type_label: DOC_TYPE_LABELS[r.doc_type] || "บัตรต่างชาติ",
        stay_category: r.stay_category || "OTHER",
        stay_category_label: STAY_CATEGORY_LABELS[r.stay_category] || "พำนักชั่วคราว",
        stay_status: st,
      };
    })
    .filter(Boolean);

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
        `SELECT up.first_name, up.last_name, up.nickname
         FROM user_accounts ua
         LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
         WHERE ua.account_id = $1 LIMIT 1`,
        [accountId]
      );
      const posRes = await pgPool.query(
        `SELECT COALESCE(NULLIF(TRIM(upos.custom_position_title), ''), sp.position_name) AS position_title
         FROM user_positions upos
         LEFT JOIN sys_positions sp ON sp.position_id = upos.position_id
         WHERE upos.account_id = $1 AND COALESCE(upos.is_active, true) = true
         ORDER BY upos.id DESC LIMIT 1`,
        [accountId]
      );
      const u = userRes.rows[0] || {};
      const posTitle = String(posRes.rows[0]?.position_title || "").trim();
            const rawShort = String(u.nickname || u.first_name || "").trim();
      const shortName = rawShort
        .replace(/^(ผู้ใหญ่บ้าน|ผู้ใหญ่|ผู้ช่วยผู้ใหญ่บ้าน|ผู้ช่วย|กำนัน|อสม\.?|คุณ)\s*/g, "")
        .trim() || rawShort;

      let callName = shortName ? `คุณ${shortName}` : "";
      if (/ผู้ใหญ่บ้าน/.test(posTitle) && !/ผู้ช่วย/.test(posTitle)) callName = `ผู้ใหญ่${shortName}`;
      else if (/ผู้ช่วยผู้ใหญ่บ้าน/.test(posTitle)) callName = `ผู้ช่วย${shortName}`;
      else if (/กำนัน/.test(posTitle)) callName = `กำนัน${shortName}`;
      else if (/อสม/.test(posTitle)) callName = `อสม.${shortName}`;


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
      overstay_count: stayAlerts.filter((a) => a.stay_status.is_overstay).length,
      expiring_soon_count: stayAlerts.filter((a) => a.stay_status.is_expiring_soon).length,
    },
    floating_arrivals: floatingArrivals,
    stay_alerts: stayAlerts,
  };
}

module.exports = function createPopulationVoiceRoutes(pgPool) {
  const router = express.Router();
  router.use(express.json({ limit: "15mb" }));

  // เรียกเตรียมคอลัมน์ทันทีตอนเปิดเซิร์ฟเวอร์
  ensurePopulationColumns(pgPool);

  // 0. ตรวจสอบสถานะ Gemini API Key & ตรวจเลข 13 หลัก
  router.get("/ai/health", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(500).json({ success: false, has_key: false, message: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY" });
    }
    try {
      const check = await httpsJsonRequest("GET", `/v1beta/models?key=${encodeURIComponent(apiKey)}`, null, 15000);
      if (check.status !== 200) {
        return res.status(check.status || 500).json({
          success: false,
          has_key: true,
          key_tail: apiKey.slice(-4),
          error: check.data?.error?.message || "Gemini key rejected",
        });
      }
      const flashModels = (check.data?.models || [])
        .map((m) => String(m.name || "").replace(/^models\//, ""))
        .filter((n) => /flash/i.test(n) && !/(tts|image|audio)/i.test(n))
        .slice(0, 6);
      res.json({ success: true, has_key: true, key_tail: apiKey.slice(-4), available_flash_models: flashModels });
    } catch (err) {
      res.status(500).json({ success: false, has_key: true, error: err.message });
    }
  });

  router.post("/ai/validate-citizen-id", async (req, res) => {
    try {
      const result = await analyzeThaiCitizenId(pgPool, req.body?.citizen_id);
      res.json({ success: true, data: result });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 1. สรุปข้อมูลหมู่บ้าน (รวม Overstay & ผู้มาอาศัยแฝง)
  router.get("/ai/population-briefing/:village_id", async (req, res) => {
    try {
      const data = await fetchVillageBriefing(pgPool, req.params.village_id, req.query.account_id || null);
      res.json({ success: true, data });
    } catch (err) {
      console.error("[population-briefing] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 2. ดึงรายชื่อสมาชิกในบ้านพร้อมคำนวณประเภทบัตร + สถานะ Overstay สด
  router.get("/ai/household-members/:household_id", async (req, res) => {
    try {
      await ensurePopulationColumns(pgPool);
      const { household_id } = req.params;
      const result = await pgPool.query(
        `SELECT * FROM household_members
         WHERE household_id = $1
         ORDER BY status DESC, is_head_of_household DESC, first_name ASC`,
        [household_id]
      );
      const enriched = (result.rows || []).map((m) => {
        const docType = normalizeDocType(m.doc_type, m.is_foreigner, m.citizen_id);
        const stayCat = normalizeStayCategory(m.stay_category, m.is_foreigner, docType, m.citizen_id);
        const cleanId = String(m.citizen_id || "").replace(/\D/g, "");
        const typeCode = m.citizen_type_code || (cleanId.length === 13 ? cleanId[0] : (m.is_foreigner ? "FOREIGN" : ""));
        const typeLabel =
          m.citizen_type_label ||
          (PERSON_TYPE_MAP[typeCode] ? `ประเภท ${typeCode}: ${PERSON_TYPE_MAP[typeCode]}` : DOC_TYPE_LABELS[docType]);

        return {
          ...m,
          doc_type: docType,
          doc_type_label: DOC_TYPE_LABELS[docType] || docType,
          stay_category: stayCat,
          stay_category_label: STAY_CATEGORY_LABELS[stayCat] || stayCat,
          citizen_type_code: typeCode,
          citizen_type_label: typeLabel,
          stay_status: computeStayStatus(m),
        };
      });
      res.json({ success: true, data: enriched });
    } catch (err) {
      console.error("[ai/household-members GET] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 3. บันทึกเป้าหมายหมู่บ้าน
  router.put("/ai/village-targets/:village_id", async (req, res) => {
    try {
      const { village_id } = req.params;
      const targetHouses = Math.max(0, parseInt(req.body?.target_houses ?? 0, 10) || 0);
      const targetPop = Math.max(0, parseInt(req.body?.target_population ?? 0, 10) || 0);
      const upd = await pgPool.query(
        `UPDATE villages SET household_count = $1, population_count = $2
         WHERE village_id = $3 RETURNING village_id, village_no, village_name, household_count, population_count`,
        [targetHouses, targetPop, village_id]
      );
      if (upd.rowCount === 0) return res.status(404).json({ success: false, message: "ไม่พบข้อมูลหมู่บ้านนี้" });
      res.json({ success: true, message: "บันทึกเป้าหมายการลงพื้นที่สำเร็จ", data: upd.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 4. เพิ่ม/แก้ไขบ้าน
  router.post("/ai/households", async (req, res) => {
    try {
      const {
        village_id, house_no, expected_member_count = 1,
        occupancy_status = "OWNER_OCCUPIED", latitude = null, longitude = null, created_by = null,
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
        return res.status(400).json({ success: false, message: `บ้านเลขที่ ${cleanHouseNo} มีอยู่ในหมู่บ้านนี้แล้วค่ะ` });
      }
      const occ = normalizeOccupancyStatus(occupancy_status);
      const expCount = occ === "EMPTY" ? 0 : Math.max(0, parseInt(expected_member_count, 10) || 1);
      const latVal = latitude !== null && latitude !== "" && !Number.isNaN(Number(latitude)) ? Number(latitude) : null;
      const lngVal = longitude !== null && longitude !== "" && !Number.isNaN(Number(longitude)) ? Number(longitude) : null;
      const creator = isValidUuid(created_by) ? created_by : null;

      const ins = await pgPool.query(
        `INSERT INTO households (village_id, house_no, expected_member_count, occupancy_status, latitude, longitude, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [village_id, cleanHouseNo, expCount, occ, latVal, lngVal, creator]
      );
      res.json({ success: true, message: "เพิ่มข้อมูลบ้านสำเร็จ", data: ins.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.put("/ai/households/:household_id", async (req, res) => {
    try {
      const { household_id } = req.params;
      const { house_no, expected_member_count, occupancy_status, latitude, longitude } = req.body || {};
      const oldRes = await pgPool.query(`SELECT * FROM households WHERE household_id = $1 LIMIT 1`, [household_id]);
      if (oldRes.rowCount === 0) return res.status(404).json({ success: false, message: "ไม่พบข้อมูลบ้านหลังนี้" });
      const old = oldRes.rows[0];
      const nextHouseNo = String(house_no || old.house_no || "").trim();
      const nextOcc = occupancy_status ? normalizeOccupancyStatus(occupancy_status) : (old.occupancy_status || "OWNER_OCCUPIED");
      const nextExp =
        expected_member_count !== undefined && expected_member_count !== ""
          ? Math.max(0, parseInt(expected_member_count, 10) || 0)
          : (old.expected_member_count || 0);
      const nextLat = latitude !== undefined && latitude !== null && latitude !== "" && !Number.isNaN(Number(latitude)) ? Number(latitude) : old.latitude;
      const nextLng = longitude !== undefined && longitude !== null && longitude !== "" && !Number.isNaN(Number(longitude)) ? Number(longitude) : old.longitude;

      const upd = await pgPool.query(
        `UPDATE households SET house_no = $1, expected_member_count = $2, occupancy_status = $3, latitude = $4, longitude = $5
         WHERE household_id = $6 RETURNING *`,
        [nextHouseNo, nextExp, nextOcc, nextLat, nextLng, household_id]
      );
      res.json({ success: true, message: "แก้ไขข้อมูลบ้านสำเร็จ", data: upd.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 5. เพิ่ม/แก้ไขสมาชิก (รองรับบัตรเฉพาะต่างชาติ + ประเภทการพำนัก + วันหมดสิทธิ์ Overstay + ล็อกเลขบัตรถาวร)
  router.post("/ai/household-members", async (req, res) => {
    try {
      await ensurePopulationColumns(pgPool);
      const b = req.body || {};
      const householdId = b.household_id;
      const firstName = String(b.first_name || "").trim();
      const lastName = String(b.last_name || "").trim();

      if (!householdId || !firstName || !lastName) {
        return res.status(400).json({ success: false, message: "กรุณาระบุบ้าน ชื่อจริง และนามสกุลให้ครบถ้วน" });
      }

      const rawCitizenDigits = String(b.citizen_id || "").replace(/\D/g, "");
      const docType = normalizeDocType(b.doc_type, Boolean(b.is_foreigner), rawCitizenDigits);
      const isForeigner =
        Boolean(b.is_foreigner) ||
        docType !== "THAI_ID" ||
        (rawCitizenDigits.length === 13 && ["0", "6", "7", "8"].includes(rawCitizenDigits[0]));

      let cleanCitizenId = null;
      let cleanPassport = String(b.passport_no || "").trim().toUpperCase() || null;
      let cleanWorkPermit = String(b.work_permit_no || "").trim().toUpperCase() || null;
      let citizenTypeCode = isForeigner ? docType : "";
      let citizenTypeLabel = DOC_TYPE_LABELS[docType] || "เอกสารประจำตัว";

      // ตรวจเลข 13 หลักตามมาตรฐานกรมการปกครอง (บังคับสำหรับบัตรประชาชนไทยและบัตรสีชมพู หรือเมื่อมีการกรอกเลข 13 หลัก)
      if (docType === "THAI_ID" || docType === "PINK_CARD" || rawCitizenDigits.length > 0) {
        const idCheck = await analyzeThaiCitizenId(pgPool, rawCitizenDigits);
        if (!idCheck.valid) {
          return res.status(400).json({
            success: false,
            message: `ไม่สามารถบันทึกได้: ${idCheck.reason}`,
            id_analysis: idCheck,
          });
        }
        cleanCitizenId = idCheck.cleaned;
        citizenTypeCode = idCheck.citizen_type_code;
        citizenTypeLabel = `ประเภท ${idCheck.citizen_type_code}: ${idCheck.citizen_type_label}`;
      }

      if (!cleanCitizenId && !cleanPassport && !cleanWorkPermit) {
        return res.status(400).json({
          success: false,
          message: "กรุณาระบุอย่างน้อย 1 รายการ: เลขบัตร 13 หลัก, เลขพาสปอร์ต หรือเลขใบอนุญาตทำงาน",
        });
      }

      const residentType = b.resident_type === "NON_REGISTERED" ? "NON_REGISTERED" : "REGISTERED";
      const stayCategory = normalizeStayCategory(b.stay_category, isForeigner, docType, cleanCitizenId || "");
      const stayExpiryCE = stayCategory === "THAI_CITIZEN" ? null : normalizeDateToCE(b.stay_permit_expiry_date);
      const entryDateCE = normalizeDateToCE(b.entry_date);

      // เช็กซ้ำในบ้านเดียวกัน และเช็กซ้ำทะเบียนบ้านหลักที่อื่น
      const dupConditions = [];
      const dupParams = [];
      if (cleanCitizenId) {
        dupParams.push(cleanCitizenId);
        dupConditions.push(`citizen_id = $${dupParams.length}`);
      }
      if (cleanPassport) {
        dupParams.push(cleanPassport);
        dupConditions.push(`passport_no = $${dupParams.length}`);
      }
      if (cleanWorkPermit) {
        dupParams.push(cleanWorkPermit);
        dupConditions.push(`work_permit_no = $${dupParams.length}`);
      }

      if (dupConditions.length > 0) {
        const dupRes = await pgPool.query(
          `SELECT member_id, household_id, resident_type, status
           FROM household_members WHERE ${dupConditions.join(" OR ")}`,
          dupParams
        );
        if (dupRes.rows.find((r) => String(r.household_id) === String(householdId))) {
          return res.status(400).json({
            success: false,
            message: "เลขบัตร/พาสปอร์ตนี้มีรายชื่ออยู่ในบ้านหลังนี้แล้ว ไม่สามารถบันทึกซ้ำได้",
          });
        }
        if (
          residentType === "REGISTERED" &&
          dupRes.rows.find((r) => r.resident_type === "REGISTERED" && r.status === "ACTIVE")
        ) {
          return res.status(400).json({
            success: false,
            message: "เลขประจำตัวนี้มีชื่อในทะเบียนบ้านหลักที่บ้านหลังอื่นแล้ว กรุณาเลือกกลุ่ม 'ผู้อยู่อาศัยแฝง' แทน",
          });
        }
      }

      const relationship = String(b.relationship || "ผู้อาศัย").trim();
      const isHead = relationship === "เจ้าบ้าน";
      const status = b.status === "INACTIVE" ? "INACTIVE" : "ACTIVE";
      const livingStatus =
        b.living_status && ["LIVING_HERE", "MOVED_AWAY", "DECEASED"].includes(b.living_status)
          ? b.living_status
          : (status === "ACTIVE" ? "LIVING_HERE" : "MOVED_AWAY");
      const dobCE = normalizeDateToCE(b.date_of_birth);
      const gender = ["MALE", "FEMALE", "OTHER"].includes(String(b.gender || "").toUpperCase())
        ? String(b.gender).toUpperCase()
        : "MALE";
      const nationality = isForeigner ? String(b.nationality || "ไม่ระบุ").trim() : "ไทย";

      const ins = await pgPool.query(
        `INSERT INTO household_members (
           household_id, citizen_id, first_name, last_name, nickname, gender, date_of_birth,
           is_foreigner, passport_no, nationality, resident_type, relationship, note,
           status, living_status, is_head_of_household, origin_location,
           doc_type, citizen_type_code, citizen_type_label, stay_category,
           work_permit_no, stay_permit_expiry_date, entry_date
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
         RETURNING *`,
        [
          householdId, cleanCitizenId, firstName, lastName, b.nickname || "", gender, dobCE,
          isForeigner, cleanPassport, nationality, residentType, relationship, b.note || "",
          status, livingStatus, isHead, b.origin_location || "",
          docType, citizenTypeCode, citizenTypeLabel, stayCategory,
          cleanWorkPermit, stayExpiryCE, entryDateCE,
        ]
      );
      res.json({ success: true, message: "บันทึกข้อมูลสมาชิกสำเร็จ", data: ins.rows[0] });
    } catch (err) {
      console.error("[ai/household-members POST] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // แก้ไขข้อมูลสมาชิก — ล็อกเลขบัตร/พาสปอร์ตถาวร (อัปเดตวันหมดสิทธิ์พำนัก/ต่อวีซ่าได้)
  router.put("/ai/household-members/:member_id", async (req, res) => {
    try {
      await ensurePopulationColumns(pgPool);
      const { member_id } = req.params;
      const b = req.body || {};

      const oldRes = await pgPool.query(`SELECT * FROM household_members WHERE member_id = $1 LIMIT 1`, [member_id]);
      if (oldRes.rowCount === 0) return res.status(404).json({ success: false, message: "ไม่พบข้อมูลสมาชิกท่านนี้" });
      const old = oldRes.rows[0];

      const oldCitizen = String(old.citizen_id || "").replace(/\D/g, "");
      const oldPassport = String(old.passport_no || "").trim().toUpperCase();
      const incomingCitizen = String(b.citizen_id || "").replace(/\D/g, "");
      const incomingPassport = String(b.passport_no || "").trim().toUpperCase();

      if (oldCitizen && incomingCitizen && incomingCitizen !== oldCitizen) {
        return res.status(403).json({
          success: false,
          message: "เลขประจำตัว 13 หลักถูกล็อกถาวร ไม่สามารถแก้ไขได้หลังบันทึกแล้วค่ะ",
        });
      }
      if (oldPassport && incomingPassport && incomingPassport !== oldPassport) {
        return res.status(403).json({
          success: false,
          message: "เลขพาสปอร์ตถูกล็อกถาวร ไม่สามารถแก้ไขได้หลังบันทึกแล้วค่ะ",
        });
      }

      let finalCitizenId = old.citizen_id;
      let finalPassport = old.passport_no;
      let finalWorkPermit = old.work_permit_no || (String(b.work_permit_no || "").trim().toUpperCase() || null);
      let finalDocType = normalizeDocType(b.doc_type || old.doc_type, Boolean(old.is_foreigner), finalCitizenId || incomingCitizen);
      let finalTypeCode = old.citizen_type_code;
      let finalTypeLabel = old.citizen_type_label;

      // หากเดิมยังว่างและเพิ่งกรอกเลขครั้งแรก -> ตรวจมาตรฐาน 5 ชุดก่อนบันทึก
      if (!oldCitizen && incomingCitizen) {
        const idCheck = await analyzeThaiCitizenId(pgPool, incomingCitizen);
        if (!idCheck.valid) {
          return res.status(400).json({ success: false, message: `เลขบัตรไม่ถูกต้อง: ${idCheck.reason}` });
        }
        finalCitizenId = idCheck.cleaned;
        finalTypeCode = idCheck.citizen_type_code;
        finalTypeLabel = `ประเภท ${idCheck.citizen_type_code}: ${idCheck.citizen_type_label}`;
      }
      if (!oldPassport && incomingPassport) {
        finalPassport = incomingPassport;
      }

      const finalIsForeigner = Boolean(old.is_foreigner) || finalDocType !== "THAI_ID";
      const stayCategory = normalizeStayCategory(
        b.stay_category || old.stay_category,
        finalIsForeigner,
        finalDocType,
        finalCitizenId || ""
      );
      const stayExpiryCE =
        stayCategory === "THAI_CITIZEN"
          ? null
          : (b.stay_permit_expiry_date !== undefined
              ? normalizeDateToCE(b.stay_permit_expiry_date)
              : old.stay_permit_expiry_date);
      const entryDateCE = b.entry_date !== undefined ? normalizeDateToCE(b.entry_date) : old.entry_date;

      const firstName = String(b.first_name || old.first_name || "").trim();
      const lastName = String(b.last_name || old.last_name || "").trim();
      const nickname = b.nickname !== undefined ? b.nickname : old.nickname;
      const gender = b.gender || old.gender || "MALE";
      const dobCE = b.date_of_birth !== undefined ? normalizeDateToCE(b.date_of_birth) : old.date_of_birth;
      const residentType = b.resident_type || old.resident_type || "REGISTERED";
      const relationship = b.relationship || old.relationship || "ผู้อาศัย";
      const isHead = relationship === "เจ้าบ้าน";
      const note = b.note !== undefined ? b.note : old.note;
      const status = b.status || old.status || "ACTIVE";
      const livingStatus =
        b.living_status && ["LIVING_HERE", "MOVED_AWAY", "DECEASED"].includes(b.living_status)
          ? b.living_status
          : (status === "ACTIVE" ? "LIVING_HERE" : (old.living_status === "DECEASED" ? "DECEASED" : "MOVED_AWAY"));
      const nationality = finalIsForeigner ? (b.nationality || old.nationality || "ไม่ระบุ") : "ไทย";

      const upd = await pgPool.query(
        `UPDATE household_members
         SET citizen_id = $1, first_name = $2, last_name = $3, nickname = $4, gender = $5, date_of_birth = $6,
             is_foreigner = $7, passport_no = $8, nationality = $9, resident_type = $10, relationship = $11,
             note = $12, status = $13, living_status = $14, is_head_of_household = $15,
             doc_type = $16, citizen_type_code = $17, citizen_type_label = $18,
             stay_category = $19, work_permit_no = $20, stay_permit_expiry_date = $21, entry_date = $22
         WHERE member_id = $23 RETURNING *`,
        [
          finalCitizenId, firstName, lastName, nickname, gender, dobCE,
          finalIsForeigner, finalPassport, nationality, residentType, relationship,
          note, status, livingStatus, isHead,
          finalDocType, finalTypeCode, finalTypeLabel,
          stayCategory, finalWorkPermit, stayExpiryCE, entryDateCE, member_id,
        ]
      );
      res.json({ success: true, message: "แก้ไขข้อมูลสมาชิกสำเร็จ (คงเลขประจำตัวเดิมไว้ตามระบบล็อก)", data: upd.rows[0] });
    } catch (err) {
      console.error("[ai/household-members PUT] error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.put("/ai/household-members/:member_id/living-status", async (req, res) => {
    try {
      const { member_id } = req.params;
      const raw = String(req.body?.living_status || "LIVING_HERE").toUpperCase();
      const livingStatus = ["LIVING_HERE", "MOVED_AWAY", "DECEASED"].includes(raw) ? raw : "LIVING_HERE";
      const status = livingStatus === "LIVING_HERE" ? "ACTIVE" : "INACTIVE";
      const upd = await pgPool.query(
        `UPDATE household_members SET living_status = $1, status = $2
         WHERE member_id = $3 RETURNING member_id, household_id, first_name, last_name, status, living_status`,
        [livingStatus, status, member_id]
      );
      if (upd.rowCount === 0) return res.status(404).json({ success: false, message: "ไม่พบข้อมูลสมาชิก" });
      res.json({ success: true, message: "อัปเดตสถานะสำเร็จ", data: upd.rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 6. โหมดสแกนบัตร AI Vision — รองรับบัตรประชาชนไทย + บัตรสีชมพู + Work Permit + พาสปอร์ต/วีซ่า + บัตรผ่านแดน
  router.post("/ai/scan-id-card", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) return res.status(500).json({ success: false, message: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY" });

    const { image_base64, mime_type = "image/jpeg", village_id = null } = req.body || {};
    if (!image_base64) return res.status(400).json({ success: false, message: "กรุณาถ่ายรูปหรือเลือกรูปบัตรก่อนกดสแกน" });

    try {
      let cleanBase64 = String(image_base64).trim();
      let detectedMime = mime_type || "image/jpeg";
      const dataUrlMatch = cleanBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (dataUrlMatch) {
        detectedMime = dataUrlMatch[1];
        cleanBase64 = dataUrlMatch[2];
      }

      const systemInstruction = `
คุณคือระบบ AI Vision อ่านเอกสารประจำตัวทุกประเภทในประเทศไทยอย่างแม่นยำ 100%

รองรับเอกสาร 6 ประเภท (ระบุลงใน doc_type):
1. "THAI_ID": บัตรประจำตัวประชาชนไทย (สีฟ้า เลข 13 หลักขึ้นต้น 1-5 หรือ 8) -> is_foreigner = false (ยกเว้นถ้าหลักแรกเป็น 8 และไม่ใช่คนไทย), stay_category = "THAI_CITIZEN", stay_permit_expiry_date = "" (คนไทยไม่มีวันหมดสิทธิ์พำนัก)
2. "PINK_CARD": บัตรประจำตัวคนซึ่งไม่มีสัญชาติไทย (บัตรสีชมพู เลข 13 หลักขึ้นต้น 0, 6, 7 หรือ 00) -> is_foreigner = true, เก็บเลข 13 หลักลง citizen_id, stay_category = "PINK_CARD_RESIDENT", ดึงวันหมดอายุบนบัตรลง stay_permit_expiry_date (แปลงเป็น ค.ศ. YYYY-MM-DD)
3. "WORK_PERMIT": ใบอนุญาตทำงานของคนต่างด้าว (Work Permit / บัตรแรงงานต่างด้าว) -> is_foreigner = true, เก็บเลขใบอนุญาตลง work_permit_no, ถ้ามีเลข 13 หลักบนบัตรให้เก็บลง citizen_id ด้วย, ถ้ามีเลขพาสปอร์ตเก็บลง passport_no, stay_category = "WORK_MOU", ดึงวันหมดอายุใบอนุญาตลง stay_permit_expiry_date
4. "PASSPORT": หนังสือเดินทาง / หน้าวีซ่า / ตราประทับ ตม. -> is_foreigner = true, เก็บเลขหนังสือเดินทางลง passport_no, แปลงสัญชาติเป็นภาษาไทย (เช่น เมียนมา, ลาว, กัมพูชา, จีน, อังกฤษ), เดา stay_category จากประเภทวีซ่า (Non-B -> WORK_MOU, Non-O -> FAMILY หรือ RETIREMENT, Non-ED -> EDUCATION, TR/ผ.60 -> TOURIST), หากเห็นตราประทับ "Admitted Until / Permitted to stay until / อนุญาตให้อยู่ถึง" ให้เก็บวันนั้นลง stay_permit_expiry_date (YYYY-MM-DD)
5. "BORDER_PASS": บัตรผ่านแดน (Border Pass) -> is_foreigner = true, เก็บเลขบัตรลง passport_no, stay_category = "BORDER_PASS", ดึงวันหมดอายุลง stay_permit_expiry_date
6. "CI_TD": เอกสารรับรองบุคคล (Certificate of Identity - CI / Travel Document) -> is_foreigner = true, เก็บเลขลง passport_no, stay_category = "WORK_MOU", ดึงวันหมดอายุลง stay_permit_expiry_date

กติกาการแกะข้อมูล:
- ตัดคำนำหน้าชื่อ (นาย / นาง / นางสาว / MR. / MRS. / MISS / MS. / ด.ช. / ด.ญ.) ออกจาก first_name เสมอ และแปลงเป็น gender ("MALE" หรือ "FEMALE")
- date_of_birth และ stay_permit_expiry_date ต้องเป็นรูปแบบ ค.ศ. "YYYY-MM-DD" เสมอ (หากบนบัตรเป็น พ.ศ. ให้ลบ 543)
- house_no: ดึงเฉพาะบ้านเลขที่จากที่อยู่บนบัตร (ถ้ามี)
- หากภาพเบลอมากหรือไม่ใช่เอกสารประจำตัว ให้ตั้ง readable = false พร้อมเหตุผลใน unreadable_reason

ตอบกลับเป็น JSON เท่านั้น:
{
  "readable": true,
  "unreadable_reason": "",
  "doc_type": "THAI_ID",
  "is_foreigner": false,
  "citizen_id": "",
  "passport_no": "",
  "work_permit_no": "",
  "nationality": "ไทย",
  "stay_category": "THAI_CITIZEN",
  "stay_permit_expiry_date": "",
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
          { text: "กรุณาอ่านข้อมูลและแยกประเภทเอกสารจากภาพนี้ให้ครบถ้วนตามรูปแบบ JSON ที่กำหนด" },
          { inlineData: { mimeType: detectedMime, data: cleanBase64 } },
        ],
      });

      if (ai.readable === false) {
        return res.status(400).json({
          success: false,
          message: ai.unreadable_reason || "ภาพไม่ชัดหรือไม่พบเอกสารประจำตัว กรุณาถ่ายใหม่อีกครั้งนะคะ",
        });
      }

      const rawDigits = String(ai.citizen_id || "").replace(/\D/g, "");
      const docType = normalizeDocType(ai.doc_type, Boolean(ai.is_foreigner), rawDigits);
      const isForeigner =
        Boolean(ai.is_foreigner) ||
        docType !== "THAI_ID" ||
        (rawDigits.length === 13 && ["0", "6", "7", "8"].includes(rawDigits[0]));

      const idAnalysis =
        rawDigits.length > 0 || docType === "THAI_ID" || docType === "PINK_CARD"
          ? await analyzeThaiCitizenId(pgPool, rawDigits)
          : null;

      const cleanCitizenId = idAnalysis?.cleaned || "";
      const cleanPassport = String(ai.passport_no || "").trim().toUpperCase();
      const cleanWorkPermit = String(ai.work_permit_no || "").trim().toUpperCase();
      const stayCategory = normalizeStayCategory(ai.stay_category, isForeigner, docType, cleanCitizenId);
      const stayExpiryCE = stayCategory === "THAI_CITIZEN" ? "" : (normalizeDateToCE(ai.stay_permit_expiry_date) || "");
      const dobCE = normalizeDateToCE(ai.date_of_birth) || "";

      let birthDay = "", birthMonth = "", birthYearBE = "";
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
          `SELECT h.*, (SELECT COUNT(*)::int FROM household_members m WHERE m.household_id = h.household_id) AS current_count
           FROM households h WHERE h.village_id = $1 AND TRIM(h.house_no) = $2 LIMIT 1`,
          [village_id, extractedHouseNo]
        );
        if (hRes.rowCount > 0) matchedHousehold = hRes.rows[0];
      }

      let duplicateMember = null;
      const checkConds = [];
      const checkParams = [];
      if (cleanCitizenId) { checkParams.push(cleanCitizenId); checkConds.push(`m.citizen_id = $${checkParams.length}`); }
      if (cleanPassport) { checkParams.push(cleanPassport); checkConds.push(`m.passport_no = $${checkParams.length}`); }
      if (cleanWorkPermit) { checkParams.push(cleanWorkPermit); checkConds.push(`m.work_permit_no = $${checkParams.length}`); }
      if (checkConds.length > 0) {
        const dupRes = await pgPool.query(
          `SELECT m.member_id, m.household_id, m.first_name, m.last_name, m.resident_type, m.status, h.house_no
           FROM household_members m LEFT JOIN households h ON h.household_id = m.household_id
           WHERE ${checkConds.join(" OR ")} LIMIT 1`,
          checkParams
        );
        if (dupRes.rowCount > 0) duplicateMember = dupRes.rows[0];
      }

      const stayStatus = computeStayStatus({
        is_foreigner: isForeigner,
        doc_type: docType,
        stay_category: stayCategory,
        citizen_id: cleanCitizenId,
        stay_permit_expiry_date: stayExpiryCE,
      });

      res.json({
        success: true,
        data: {
          doc_type: docType,
          doc_type_label: DOC_TYPE_LABELS[docType] || docType,
          is_foreigner: isForeigner,
          citizen_id: cleanCitizenId,
          citizen_id_formatted: cleanCitizenId ? formatCitizenIdDisplay(cleanCitizenId) : "",
          citizen_id_valid: idAnalysis ? Boolean(idAnalysis.valid) : true,
          citizen_id_analysis: idAnalysis,
          passport_no: cleanPassport,
          work_permit_no: cleanWorkPermit,
          nationality: isForeigner ? String(ai.nationality || "").trim() : "ไทย",
          stay_category: stayCategory,
          stay_category_label: STAY_CATEGORY_LABELS[stayCategory] || stayCategory,
          stay_permit_expiry_date: stayExpiryCE,
          stay_status: stayStatus,
          title: String(ai.title || "").trim(),
          first_name: String(ai.first_name || "").trim(),
          last_name: String(ai.last_name || "").trim(),
          gender: ["MALE", "FEMALE", "OTHER"].includes(String(ai.gender || "").toUpperCase())
            ? String(ai.gender).toUpperCase()
            : "",
          date_of_birth: dobCE,
          dob_thai_display: dobCE ? formatThaiDateSpeech(dobCE) : "",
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
      res.status(500).json({ success: false, message: buildFriendlyError(rawErr), debug_error: rawErr });
    }
  });

  // 7. โหมดสนทนาด้วยเสียง "ไซรัส (Cyrus)" — ครบทั้งเป้าหมาย, บ้าน, ประชากร, ประเภทบัตร, และตรวจสิทธิ์ Overstay
  router.post("/ai/population-assistant", async (req, res) => {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(500).json({ success: false, reply_speech: "ระบบยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Railway ค่ะ" });
    }

    const {
      village_id, account_id = null, user_name = "ผู้ใช้งาน",
      user_message = "", messages = [], draft_state = {}, current_gps = null,
    } = req.body || {};

    if (!village_id) {
      return res.status(400).json({ success: false, reply_speech: "ไม่พบรหัสหมู่บ้านของบัญชีนี้ค่ะ" });
    }

    try {
      const briefing = await fetchVillageBriefing(pgPool, village_id, account_id);
      const { village, households, stats, floating_arrivals, stay_alerts, caller_info } = briefing;
      const callName = caller_info.display_call_name || `คุณ${user_name}`;

      let activeHouse = null;
      if (draft_state?.active_household_id) {
        activeHouse = households.find((h) => String(h.household_id) === String(draft_state.active_household_id));
      } else if (draft_state?.active_house_no) {
        activeHouse = households.find((h) => String(h.house_no).trim() === String(draft_state.active_house_no).trim());
      }

      let activeMembers = [];
      if (activeHouse) {
        const memRes = await pgPool.query(
          `SELECT member_id, citizen_id, passport_no, work_permit_no, is_foreigner, nationality,
                  doc_type, citizen_type_code, citizen_type_label, stay_category, stay_permit_expiry_date,
                  first_name, last_name, nickname, gender, date_of_birth,
                  resident_type, relationship, status, living_status, is_head_of_household, note
           FROM household_members
           WHERE household_id = $1
           ORDER BY status DESC, is_head_of_household DESC, first_name ASC`,
          [activeHouse.household_id]
        );
        activeMembers = (memRes.rows || []).map((m) => ({ ...m, stay_status: computeStayStatus(m) }));
      }

      const recentHistory = (Array.isArray(messages) ? messages : [])
        .slice(-14)
        .map((m) => `${m.role === "user" ? "ผู้ใช้" : "ไซรัส"}: ${m.text}`)
        .join("\n");

      const systemInstruction = `
คุณคือ "ไซรัส" (Cyrus) ผู้ช่วย AI หญิงประจำตัวผู้ใหญ่บ้านและทีมพัฒนาหมู่บ้านบ้านเรา
บุคลิก:
- เป็นผู้หญิง แทนตัวเองว่า "ไซรัส" เสมอ (ห้ามใช้ "ผม" หรือ "ครับ" เด็ดขาด!)
- ใช้คำลงท้ายสุภาพผู้หญิงให้ถูกหลักภาษาไทย: บอกเล่าใช้ "ค่ะ", คำถามใช้ "คะ", อ่อนโยนใช้ "นะคะ" (ห้ามเขียน "นะค่ะ")
- อบอุ่น เป็นธรรมชาติ มีความเป็นมนุษย์ เรียกผู้ใช้ว่า "${callName}" สั้น กระชับ

กฎเหล็กทะเบียนราษฎร:
1. เลขบัตร 13 หลักและเลขพาสปอร์ต **ถูกล็อกถาวร ห้ามแก้ไขหลังบันทึก** (แต่สามารถอัปเดตวันหมดอายุสิทธิ์พำนัก/วีซ่าได้เมื่อมีการต่ออายุ)
2. ห้ามบันทึกเลข 13 หลักปลอม (ระบบตรวจมาตรฐาน 5 ชุด + Mod 11)
3. รองรับชาวต่างชาติและบัตรเฉพาะทุกประเภท:
   - doc_type: "THAI_ID" | "PINK_CARD" (บัตรสีชมพูมีเลข 13 หลัก) | "PASSPORT" | "WORK_PERMIT" | "BORDER_PASS" | "CI_TD" | "OTHER"
   - stay_category: "THAI_CITIZEN" | "PERMANENT_RESIDENT" | "PINK_CARD_RESIDENT" | "WORK_MOU" | "TOURIST" | "FAMILY" | "RETIREMENT" | "EDUCATION" | "BORDER_PASS" | "OTHER"
   - หากเพิ่มชาวต่างชาติ ให้ถามประเภทบัตร/ประเภทการมาอยู่ในไทย และวันหมดอายุสิทธิ์พำนัก (stay_permit_expiry_date รูปแบบ YYYY-MM-DD) ด้วย เพื่อตรวจ Overstay อัตโนมัติ
4. สามารถตอบคำถามเกี่ยวกับชาวต่างชาติที่ใกล้หมดสิทธิ์หรือเกินกำหนด (Overstay) จากรายการ stay_alerts ได้ทันที

Actions ที่รองรับ:
- "SET_VILLAGE_TARGETS", "CREATE_HOUSEHOLD", "UPDATE_HOUSEHOLD", "CREATE_MEMBER", "CREATE_HOUSE_AND_MEMBER", "UPDATE_MEMBER", "UPDATE_MEMBER_LIVING_STATUS", "CHECK_CITIZEN_ID", "NONE"
- ห้ามส่ง action บันทึกก่อนสรุปทวนพร้อม confirmation_card และได้รับคำยืนยันจากผู้ใช้

ตอบเป็น JSON เท่านั้น:
{
  "reply_speech": "คำพูดภาษาไทยแบบผู้หญิง (ค่ะ/คะ/นะคะ)",
  "action_to_execute": "NONE",
  "select_house_no": null,
  "needs_confirmation": false,
  "confirmation_card": { "title": "", "rows": [{ "label": "", "value": "" }] },
  "data_payload": {
    "target_houses": null, "target_population": null,
    "household_id": null, "house_no": null, "expected_member_count": null, "occupancy_status": "OWNER_OCCUPIED",
    "member_id": null, "doc_type": "THAI_ID", "is_foreigner": false,
    "citizen_id": null, "passport_no": null, "work_permit_no": null, "nationality": "ไทย",
    "stay_category": "THAI_CITIZEN", "stay_permit_expiry_date": null,
    "first_name": null, "last_name": null, "nickname": "", "gender": "MALE",
    "date_of_birth": null, "resident_type": "REGISTERED", "relationship": "ผู้อาศัย",
    "living_status": "LIVING_HERE", "origin_location": "", "note": ""
  },
  "updated_draft_state": {
    "active_house_no": null, "active_household_id": null, "expected_member_count": null,
    "occupancy_status": null, "pending_action_type": null, "pending_data": {}
  }
}
`;

      const userPrompt = `
หมู่บ้าน: หมู่ที่ ${village.village_no || "-"} บ้าน${village.village_name || "-"} ต.${village.tambon_name_th || "-"} อ.${village.amphure_name_th || "-"} จ.${village.province_name_th || "-"}
ผู้สนทนา: ${callName} | วันนี้ (ค.ศ.): ${getBangkokDateString(new Date())} | ปี พ.ศ.: ${new Date().getFullYear() + 543}
เป้าหมายและความคืบหน้า: ${JSON.stringify(stats)}
ผู้มาอาศัยแฝงใหม่วันนี้/เมื่อวาน: ${JSON.stringify(floating_arrivals)}
แจ้งเตือนชาวต่างชาติใกล้หมดสิทธิ์ / Overstay (${stay_alerts.length} คน): ${JSON.stringify(stay_alerts)}
รายการบ้าน (${households.length} หลัง): ${JSON.stringify(households)}
สมาชิกในบ้านที่เลือก (${activeHouse ? activeHouse.house_no : "ยังไม่เลือก"}): ${JSON.stringify(activeMembers)}
draft_state: ${JSON.stringify(draft_state)}
ประวัติล่าสุด:\n${recentHistory || "(เริ่มใหม่)"}
ข้อความล่าสุด: "${user_message}"
`;

      const ai = await callGeminiJSON({ apiKey, systemInstruction, parts: [{ text: userPrompt }] });

      let replySpeech = ai.reply_speech || "ขออภัยค่ะ ไซรัสได้ยินไม่ค่อยชัด รบกวนพูดอีกครั้งได้ไหมคะ";
      let action = String(ai.action_to_execute || "NONE").toUpperCase();
      let needsConfirmation = Boolean(ai.needs_confirmation);
      let confirmationCard = ai.confirmation_card || null;
      let payload = ai.data_payload || {};
      let nextDraftState = ai.updated_draft_state || draft_state || {};
      let dataChanged = false;
      let focusHouseholdId = nextDraftState.active_household_id || activeHouse?.household_id || null;

      // ตรวจเลข 13 หลักเข้มงวดก่อนแสดงการ์ดยืนยัน (ทั้งบัตรไทยและบัตรสีชมพู)
      const pDigits = String(payload.citizen_id || "").replace(/\D/g, "");
      if (needsConfirmation && (pDigits.length > 0 || (!payload.is_foreigner && payload.doc_type !== "PASSPORT"))) {
        if (pDigits.length > 0) {
          const chk = await analyzeThaiCitizenId(pgPool, pDigits);
          if (!chk.valid) {
            needsConfirmation = false;
            confirmationCard = null;
            action = "NONE";
            replySpeech = `เลขประจำตัว ${chk.formatted} ไม่ผ่านมาตรฐานกรมการปกครองค่ะ สาเหตุคือ ${chk.reason} รบกวนตรวจสอบและบอกเลขที่ถูกต้องอีกครั้งนะคะ`;
          } else if (confirmationCard && chk.breakdown) {
            const rows = Array.isArray(confirmationCard.rows) ? [...confirmationCard.rows] : [];
            rows.push({
              label: "ผลตรวจบัตรไทย",
              value: `ถูกต้อง (${chk.breakdown.group2.meaning} • ประเภท ${chk.breakdown.group1.code})`,
            });
            confirmationCard = { ...confirmationCard, rows };
          }
        }
      }

      if (action === "CHECK_CITIZEN_ID") {
        const chk = await analyzeThaiCitizenId(pgPool, payload.citizen_id || user_message);
        needsConfirmation = false;
        confirmationCard = null;
        if (!chk.valid) {
          replySpeech = `ไซรัสตรวจสอบเลขบัตร ${chk.formatted} แล้ว พบว่าไม่ถูกต้องตามมาตรฐานบัตรประชาชนไทยค่ะ สาเหตุคือ ${chk.reason} ค่ะ`;
        } else {
          const b = chk.breakdown;
          replySpeech = `เลขบัตร ${chk.formatted} ถูกต้องตามมาตรฐานกรมการปกครองค่ะ หลักที่ 1 คือเลข ${b.group1.code} หมายถึง ${b.group1.meaning}, ชุดที่ 2 รหัส ${b.group2.code} ออกโดย ${b.group2.meaning}, ชุดที่ 3 เลข ${b.group3.code} คือ${b.group3.title}, ชุดที่ 4 เลข ${b.group4.code} คือ${b.group4.meaning}, และหลักสุดท้ายเลข ${b.group5.code} ผ่านสูตรตรวจสอบ Mod 11 ถูกต้องร้อยเปอร์เซ็นต์ค่ะ`;
        }
      } else if (action === "SET_VILLAGE_TARGETS") {
        const tHouses = Math.max(0, parseInt(payload.target_houses ?? stats.target_houses ?? 0, 10) || 0);
        const tPop = Math.max(0, parseInt(payload.target_population ?? stats.target_population ?? 0, 10) || 0);
        if (tHouses <= 0 && tPop <= 0) {
          replySpeech = "รบกวนระบุจำนวนเป้าหมายบ้านและจำนวนประชากรทั้งหมดของหมู่บ้านอีกครั้งนะคะ";
        } else {
          await pgPool.query(`UPDATE villages SET household_count = $1, population_count = $2 WHERE village_id = $3`, [tHouses, tPop, village_id]);
          dataChanged = true;
          needsConfirmation = false;
          confirmationCard = null;
          nextDraftState = { ...nextDraftState, pending_action_type: null, pending_data: {} };
          replySpeech = `บันทึกเป้าหมายหมู่บ้านเรียบร้อยแล้วค่ะ ตั้งเป้าไว้ที่ ${tHouses} หลังคาเรือน และประชากร ${tPop} คน ตอนนี้${callName}ต้องการเริ่มเพิ่มบ้านเลขที่ไหนก่อนดีคะ?`;
        }
      } else if (action === "CREATE_HOUSEHOLD") {
        const houseNo = String(payload.house_no || nextDraftState.active_house_no || "").trim();
        const occ = normalizeOccupancyStatus(payload.occupancy_status || nextDraftState.occupancy_status || "OWNER_OCCUPIED");
        const expCount = occ === "EMPTY" ? 0 : Math.max(0, parseInt(payload.expected_member_count ?? nextDraftState.expected_member_count ?? 1, 10) || 1);
        if (!houseNo) {
          replySpeech = "รบกวนบอกบ้านเลขที่ที่ต้องการเพิ่มอีกครั้งนะคะ";
        } else {
          const dupHouse = households.find((h) => String(h.house_no).trim() === houseNo);
          if (dupHouse) {
            focusHouseholdId = dupHouse.household_id;
            needsConfirmation = false;
            confirmationCard = null;
            replySpeech = `บ้านเลขที่ ${houseNo} มีอยู่ในระบบแล้วค่ะ ต้องการเพิ่มสมาชิกเข้าบ้านนี้ต่อเลยไหมคะ?`;
          } else {
            const latVal = current_gps?.lat ? Number(current_gps.lat) : null;
            const lngVal = current_gps?.lng ? Number(current_gps.lng) : null;
            const creator = isValidUuid(account_id) ? account_id : null;
            const insH = await pgPool.query(
              `INSERT INTO households (village_id, house_no, expected_member_count, occupancy_status, latitude, longitude, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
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
            replySpeech =
              occ === "EMPTY" || expCount === 0
                ? `บันทึกบ้านเลขที่ ${createdHouse.house_no} (${occLabel}) เรียบร้อยแล้วค่ะ ต้องการเพิ่มบ้านหลังถัดไปต่อเลยไหมคะ?`
                : `บันทึกบ้านเลขที่ ${createdHouse.house_no} (${occLabel}) จำนวน ${expCount} คนเรียบร้อยแล้วค่ะ จะเพิ่มชื่อสมาชิกคนที่ 1 ต่อเลย หรือกดสแกนบัตรดีคะ?`;
          }
        }
      } else if (action === "UPDATE_HOUSEHOLD") {
        const targetId = payload.household_id || nextDraftState.active_household_id || activeHouse?.household_id;
        if (!targetId) {
          replySpeech = "รบกวนระบุบ้านเลขที่ที่ต้องการแก้ไขอีกครั้งนะคะ";
        } else {
          const target = households.find((h) => String(h.household_id) === String(targetId));
          const nextNo = String(payload.house_no || target?.house_no || "").trim();
          const nextExp = payload.expected_member_count !== null && payload.expected_member_count !== undefined
            ? Math.max(0, parseInt(payload.expected_member_count, 10) || 0)
            : Number(target?.expected_member_count || 0);
          const nextOcc = payload.occupancy_status ? normalizeOccupancyStatus(payload.occupancy_status) : (target?.occupancy_status || "OWNER_OCCUPIED");
          await pgPool.query(
            `UPDATE households SET house_no = $1, expected_member_count = $2, occupancy_status = $3 WHERE household_id = $4`,
            [nextNo, nextExp, nextOcc, targetId]
          );
          dataChanged = true;
          focusHouseholdId = targetId;
          needsConfirmation = false;
          confirmationCard = null;
          replySpeech = `แก้ไขข้อมูลบ้านเลขที่ ${nextNo} เรียบร้อยแล้วค่ะ`;
        }
      } else if (action === "CREATE_HOUSE_AND_MEMBER" || action === "CREATE_MEMBER") {
        let targetHouseholdId = payload.household_id || nextDraftState.active_household_id || activeHouse?.household_id || null;
        let targetHouseNo = String(payload.house_no || nextDraftState.active_house_no || activeHouse?.house_no || "").trim();
        let targetExpected = Math.max(1, Number(payload.expected_member_count || nextDraftState.expected_member_count || activeHouse?.expected_member_count || 1));
        const occ = normalizeOccupancyStatus(payload.occupancy_status || nextDraftState.occupancy_status || "OWNER_OCCUPIED");

        const rawDigits = String(payload.citizen_id || "").replace(/\D/g, "");
        const docType = normalizeDocType(payload.doc_type, Boolean(payload.is_foreigner), rawDigits);
        const isForeigner =
          Boolean(payload.is_foreigner) ||
          docType !== "THAI_ID" ||
          (rawDigits.length === 13 && ["0", "6", "7", "8"].includes(rawDigits[0]));

        let idCheck = null;
        if (docType === "THAI_ID" || docType === "PINK_CARD" || rawDigits.length > 0) {
          idCheck = await analyzeThaiCitizenId(pgPool, rawDigits);
        }

        const cleanCitizenId = idCheck?.valid ? idCheck.cleaned : null;
        const cleanPassport = String(payload.passport_no || "").trim().toUpperCase() || null;
        const cleanWorkPermit = String(payload.work_permit_no || "").trim().toUpperCase() || null;
        const firstName = String(payload.first_name || "").trim();
        const lastName = String(payload.last_name || "").trim();

        if (!targetHouseholdId && !targetHouseNo) {
          replySpeech = "ยังไม่ทราบบ้านเลขที่ค่ะ รบกวนบอกบ้านเลขที่ก่อนนะคะ";
        } else if (!firstName || !lastName) {
          replySpeech = "ยังขาดชื่อจริงหรือนามสกุลค่ะ รบกวนบอกชื่อและนามสกุลอีกครั้งนะคะ";
        } else if (idCheck && !idCheck.valid) {
          needsConfirmation = false;
          confirmationCard = null;
          replySpeech = `ไม่สามารถบันทึกได้ค่ะ เลขบัตร ${idCheck.formatted} ไม่ถูกต้องตามมาตรฐานไทย สาเหตุคือ ${idCheck.reason} รบกวนบอกเลขที่ถูกต้องอีกครั้งนะคะ`;
        } else if (!cleanCitizenId && !cleanPassport && !cleanWorkPermit) {
          replySpeech = "ยังไม่มีเลขบัตรประชาชน เลขพาสปอร์ต หรือเลขใบอนุญาตทำงานค่ะ รบกวนแจ้งเลขประจำตัวก่อนนะคะ";
        } else {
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
                `INSERT INTO households (village_id, house_no, expected_member_count, occupancy_status, latitude, longitude, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
                [village_id, targetHouseNo, targetExpected, occ, latVal, lngVal, creator]
              );
              targetHouseholdId = insH.rows[0].household_id;
              dataChanged = true;
            }
          }

          const stayCategory = normalizeStayCategory(payload.stay_category, isForeigner, docType, cleanCitizenId || "");
          const stayExpiryCE = stayCategory === "THAI_CITIZEN" ? null : normalizeDateToCE(payload.stay_permit_expiry_date);
          const residentType = payload.resident_type === "NON_REGISTERED" ? "NON_REGISTERED" : "REGISTERED";
          const gender = ["MALE", "FEMALE", "OTHER"].includes(String(payload.gender || "").toUpperCase())
            ? String(payload.gender).toUpperCase()
            : "MALE";
          const dobCE = normalizeDateToCE(payload.date_of_birth);
          const relationship = String(payload.relationship || "ผู้อาศัย").trim();
          const isHead = relationship === "เจ้าบ้าน";
          const nationality = isForeigner ? String(payload.nationality || "ไม่ระบุ").trim() : "ไทย";
          const typeCode = idCheck?.citizen_type_code || docType;
          const typeLabel = idCheck?.citizen_type_label
            ? `ประเภท ${idCheck.citizen_type_code}: ${idCheck.citizen_type_label}`
            : DOC_TYPE_LABELS[docType];

          await pgPool.query(
            `INSERT INTO household_members (
               household_id, citizen_id, first_name, last_name, nickname, gender, date_of_birth,
               is_foreigner, passport_no, nationality, resident_type, relationship, note,
               status, living_status, is_head_of_household, origin_location,
               doc_type, citizen_type_code, citizen_type_label, stay_category,
               work_permit_no, stay_permit_expiry_date
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
            [
              targetHouseholdId, cleanCitizenId, firstName, lastName, payload.nickname || "",
              gender, dobCE, isForeigner, cleanPassport, nationality, residentType,
              relationship, payload.note || "", "ACTIVE", "LIVING_HERE", isHead,
              payload.origin_location || "", docType, typeCode, typeLabel, stayCategory,
              cleanWorkPermit, stayExpiryCE,
            ]
          );

          dataChanged = true;
          focusHouseholdId = targetHouseholdId;
          needsConfirmation = false;
          confirmationCard = null;
          const cntRes = await pgPool.query(
            `SELECT COUNT(*)::int AS cnt FROM household_members WHERE household_id = $1 AND COALESCE(status, 'ACTIVE') = 'ACTIVE'`,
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
          replySpeech =
            currentCount < targetExpected
              ? `บันทึกข้อมูลคุณ${firstName} ${lastName} เรียบร้อยแล้วค่ะ ตอนนี้บ้านเลขที่ ${targetHouseNo} มีสมาชิก ${currentCount} จาก ${targetExpected} คน ผู้อาศัยคนที่ ${currentCount + 1} คือใครคะ?`
              : `บันทึกข้อมูลคุณ${firstName} ${lastName} เรียบร้อยแล้วค่ะ บ้านเลขที่ ${targetHouseNo} ครบทั้ง ${targetExpected} คนแล้วค่ะ ${callName}ต้องการทำรายการอื่นต่อไหมคะ?`;
        }
      } else if (action === "UPDATE_MEMBER") {
        const memberId = payload.member_id;
        if (!memberId) {
          replySpeech = "ไม่พบรหัสสมาชิกที่ต้องการแก้ไขค่ะ";
        } else {
          const oldRes = await pgPool.query(`SELECT * FROM household_members WHERE member_id = $1 LIMIT 1`, [memberId]);
          if (oldRes.rowCount === 0) {
            replySpeech = "ไม่พบข้อมูลสมาชิกท่านนี้ค่ะ";
          } else {
            const old = oldRes.rows[0];
            const incomingCitizen = String(payload.citizen_id || "").replace(/\D/g, "");
            const oldCitizen = String(old.citizen_id || "").replace(/\D/g, "");
            const incomingPassport = String(payload.passport_no || "").trim().toUpperCase();
            const oldPassport = String(old.passport_no || "").trim().toUpperCase();

            if ((oldCitizen && incomingCitizen && incomingCitizen !== oldCitizen) || (oldPassport && incomingPassport && incomingPassport !== oldPassport)) {
              needsConfirmation = false;
              confirmationCard = null;
              replySpeech = "ขออภัยค่ะ เลขบัตรประชาชนและเลขพาสปอร์ตถูกล็อกถาวร ไม่สามารถแก้ไขได้หลังบันทึกแล้วนะคะ";
            } else {
              const firstName = String(payload.first_name || old.first_name || "").trim();
              const lastName = String(payload.last_name || old.last_name || "").trim();
              const stayCat = payload.stay_category ? normalizeStayCategory(payload.stay_category, old.is_foreigner, old.doc_type, old.citizen_id) : old.stay_category;
              const stayExp = payload.stay_permit_expiry_date ? normalizeDateToCE(payload.stay_permit_expiry_date) : old.stay_permit_expiry_date;

              await pgPool.query(
                `UPDATE household_members
                 SET first_name = $1, last_name = $2, nickname = $3, gender = $4, date_of_birth = $5,
                     resident_type = $6, relationship = $7, note = $8,
                     stay_category = $9, stay_permit_expiry_date = $10
                 WHERE member_id = $11`,
                [
                  firstName, lastName,
                  payload.nickname !== undefined ? payload.nickname : old.nickname,
                  payload.gender || old.gender || "MALE",
                  payload.date_of_birth ? normalizeDateToCE(payload.date_of_birth) : old.date_of_birth,
                  payload.resident_type || old.resident_type || "REGISTERED",
                  payload.relationship || old.relationship || "ผู้อาศัย",
                  payload.note !== undefined ? payload.note : old.note,
                  stayCat, stayExp, memberId,
                ]
              );
              dataChanged = true;
              focusHouseholdId = old.household_id;
              needsConfirmation = false;
              confirmationCard = null;
              replySpeech = `อัปเดตข้อมูลคุณ${firstName} ${lastName} เรียบร้อยแล้วค่ะ`;
            }
          }
        }
      } else if (action === "UPDATE_MEMBER_LIVING_STATUS" || action === "TOGGLE_MEMBER_STATUS") {
        const memberId = payload.member_id;
        const rawLS = String(payload.living_status || "").toUpperCase();
        const livingStatus = ["LIVING_HERE", "MOVED_AWAY", "DECEASED"].includes(rawLS) ? rawLS : "MOVED_AWAY";
        const status = livingStatus === "LIVING_HERE" ? "ACTIVE" : "INACTIVE";
        if (memberId) {
          const upd = await pgPool.query(
            `UPDATE household_members SET living_status = $1, status = $2 WHERE member_id = $3 RETURNING household_id, first_name, last_name`,
            [livingStatus, status, memberId]
          );
          if (upd.rowCount > 0) {
            dataChanged = true;
            focusHouseholdId = upd.rows[0].household_id;
            needsConfirmation = false;
            confirmationCard = null;
            replySpeech = `อัปเดตสถานะของคุณ${upd.rows[0].first_name} ${upd.rows[0].last_name} เรียบร้อยแล้วค่ะ`;
          }
        }
      }

      if (!focusHouseholdId && ai.select_house_no) {
        const matched = households.find((h) => String(h.house_no).trim() === String(ai.select_house_no).trim());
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
      });
    } catch (err) {
      console.error("[population-assistant] error:", err);
      const rawErr = String(err?.message || "Unknown error");
      res.status(500).json({ success: false, reply_speech: buildFriendlyError(rawErr), debug_error: rawErr });
    }
  });

  return router;
};
