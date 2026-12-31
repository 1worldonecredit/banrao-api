require('dotenv').config();
const express = require('express');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const { Pool } = require('pg'); // <-- ต้องมีแค่บรรทัดเดียวในไฟล์
const cron = require('node-cron');
const multer = require('multer');
// ตั้งค่าให้ multer เก็บไฟล์ไว้ในหน่วยความจำ (RAM) ก่อนส่งไป Cloudflare
const upload = multer({ storage: multer.memoryStorage() });

const crypto = require('crypto');

const app = express();

const bcrypt = require('bcrypt');
// เปิดใช้งาน CORS เพื่อให้ Frontend (พอร์ต 5173) เรียกใช้งานได้
const saltRounds = 10;

// ---------------------------------------------
// ตั้งค่า Secret Key สำหรับสร้าง Token (ในระบบจริงควรเก็บไว้ในไฟล์ .env)
const JWT_SECRET = process.env.JWT_SECRET || 'mySuperSecretKeyForBookingApp2026';
const { createDeviceAuthRouter, handlePasswordLoginDeviceCheck } = require('./routes/deviceAuthRoutes');
const { createDeviceSessionAuth } = require('./middleware/requireAuthenticatedSession');

// ==========================================
// 1. ตั้งค่า CORS (ตั้งค่าไว้ที่เดียวให้จบ ครอบคลุมทุกโดเมน)
// ==========================================
const allowedOrigins = [
  'https://banrao.life',
  'https://www.banrao.life',
  'https://supper.banrao.life',
  'https://chat.banrao.life',
  'https://emp.banrao.life',
  'http://localhost:5173',
  'http://localhost:5174'
];

app.use(cors({
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOrigins.indexOf(origin) === -1) {
            return callback(new Error('CORS policy error'), false);
        }
        return callback(null, true);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-account-id', 'x-session-token'],
    credentials: true
}));

// ==========================================
// 2. ขยายขีดจำกัดให้รองรับรูปภาพสลิป
// ==========================================
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

const port = process.env.PORT || 5000;

// 🌟 สร้าง Connection Pool สำหรับ PostgreSQL (ต้องมีแค่ชุดเดียวในไฟล์)
const pgPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false // จำเป็นสำหรับการเชื่อมต่อฐานข้อมูลบน Cloud เช่น Neon
    }
});


// =========================================================================
// 🚀 ระบบ Presigned URL กลางสำหรับอัปโหลดตรงเข้า Cloudflare R2 (น้ำประปา + App Chat)
// =========================================================================
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

let r2ClientInstance = null;
function getR2Client() {
    if (r2ClientInstance) return r2ClientInstance;
    const accountId = process.env.CF_ACCOUNT_ID;
    const accessKeyId = process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

    if (!accountId || !accessKeyId || !secretAccessKey) {
        throw new Error('ยังไม่ได้ตั้งค่า CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY ใน Railway');
    }

    r2ClientInstance = new S3Client({
        region: 'auto',
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId, secretAccessKey },
        // สำคัญมาก: ป้องกัน AWS SDK รุ่นใหม่แนบ Checksum Header จนติด CORS บน Cloudflare R2
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED'
    });
    return r2ClientInstance;
}
const ALLOWED_R2_FOLDERS = new Set([
    'water/meters',
    'water/bills',
    'water/slips',
    'chat/images',
    'chat/files',
    'chat/voice',
    'shops/covers',
    'shops/gallery',
    'shops/menus',
    'shops/posts',
    'shops/ads'
]);

app.post('/api/media/presign', async (req, res) => {
    try {
        const decoded = verifyRequestJwt(req);
        const actorId = decoded?.account_id || req.headers['x-account-id'];
        if (!actorId) {
            return res.status(401).json({ success: false, message: 'กรุณาเข้าสู่ระบบก่อนอัปโหลดไฟล์' });
        }

        const bucket = process.env.R2_BUCKET_NAME;
        const publicBaseUrl = String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
        if (!bucket || !publicBaseUrl) {
            return res.status(500).json({ success: false, message: 'ยังไม่ได้ตั้งค่า R2_BUCKET_NAME หรือ R2_PUBLIC_URL' });
        }

        const folder = ALLOWED_R2_FOLDERS.has(req.body?.folder) ? req.body.folder : 'water/bills';
        const contentType = String(req.body?.contentType || 'image/jpeg').trim();
        const extMap = {
            'image/jpeg': 'jpg',
            'image/jpg': 'jpg',
            'image/png': 'png',
            'image/webp': 'webp',
            'audio/webm': 'webm',
            'audio/mp4': 'm4a',
            'application/pdf': 'pdf'
        };
        const ext = extMap[contentType.toLowerCase()] || 'jpg';
        const now = new Date();
        const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const rand = Math.random().toString(36).slice(2, 8);
        const prefix = String(req.body?.prefix || 'file').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 30) || 'file';

        // จัดโครงสร้างโฟลเดอร์แยกตามเดือน เช่น water/bills/2026-11/meter-1764...jpg
        const objectKey = `${folder}/${ym}/${prefix}-${Date.now()}-${rand}.${ext}`;

        const client = getR2Client();
        const command = new PutObjectCommand({
            Bucket: bucket,
            Key: objectKey,
            ContentType: contentType
        });

        const uploadUrl = await getSignedUrl(client, command, { expiresIn: 300 });
        const publicUrl = `${publicBaseUrl}/${objectKey}`;

        res.json({
            success: true,
            uploadUrl,
            publicUrl,
            key: objectKey
        });
    } catch (err) {
        console.error('R2 Presign Error:', err);
        res.status(500).json({ success: false, message: 'สร้างลิงก์อัปโหลด R2 ไม่สำเร็จ: ' + err.message });
    }
});
// ==========================================
// API: บันทึกข้อมูลหมู่บ้านแบบ Batch (อัปเดตชื่อตารางเป็น villages)
// ==========================================
app.post('/api/sys-villages/batch', async (req, res) => {
    const { tambon_id, villages } = req.body; 

    if (!tambon_id || !villages || villages.length === 0) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        
        let insertedCount = 0;
        for (const v of villages) {
            // 1. เช็คข้อมูลซ้ำในตาราง villages
            const check = await client.query(
                'SELECT village_id FROM villages WHERE tambon_id = $1 AND village_no = $2 AND village_name = $3', 
                [tambon_id, v.village_no, v.village_name]
            );

            if (check.rows.length === 0) {
                // 2. บันทึกข้อมูลลงตาราง villages 
                // หมายเหตุ: โครงสร้างตาราง villages ของคุณมีการตั้งค่า DEFAULT ให้หลายคอลัมน์แล้ว (เช่น village_id, is_approved_by_admin, created_at)
                // ดังนั้นเราส่งแค่ 3 คอลัมน์หลักก็พอครับ
                await client.query(
                    `INSERT INTO villages (tambon_id, village_no, village_name) VALUES ($1, $2, $3)`,
                    [tambon_id, v.village_no, v.village_name]
                );
                insertedCount++;
            }
        }

        await client.query('COMMIT');
        res.json({ success: true, message: `บันทึกข้อมูลหมู่บ้านสำเร็จ ${insertedCount} รายการ` });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Batch Insert Villages Error:", error);
        res.status(500).json({ success: false, message: `เกิดข้อผิดพลาดจากฐานข้อมูล: ${error.message}` });
    } finally {
        client.release();
    }
});
// ==========================================
// API: ดึงสถิติ Dashboard (อัปเดตชื่อตารางและฟิลด์ให้ถูกต้องเป๊ะ 100%)
// ==========================================
app.get('/api/dashboard/:userId', async (req, res) => {
    const { userId } = req.params;

    const client = await pgPool.connect();
    try {
        // 🌟 1. ดึง "เป้าหมาย" จากตาราง villages (ใช้ชื่อคอลัมน์ household_count, population_count)
        const userResult = await client.query(`
            SELECT u.village_id, v.household_count, v.population_count
            FROM user_accounts u
            LEFT JOIN villages v ON u.village_id = v.village_id
            WHERE u.account_id = $1
        `, [userId]);
        
        if (userResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลผู้ใช้งาน' });
        }
        
        const villageId = userResult.rows[0].village_id;
        
        // แปลงชื่อให้ตรงกับที่หน้า Dashboard.jsx รอรับอยู่
        const targetHouses = userResult.rows[0].household_count || 0;
        const targetPop = userResult.rows[0].population_count || 0;

        // 2. นับจำนวน "ครัวเรือนที่ลงทะเบียนจริง"
        const houseResult = await client.query(`
            SELECT COUNT(household_id) as total_houses 
            FROM households 
            WHERE village_id = $1
        `, [villageId]);

        // 3. นับจำนวน "ประชากรที่ลงทะเบียนจริง"
        const popResult = await client.query(`
            SELECT COUNT(hm.member_id) as total_population 
            FROM household_members hm
            JOIN households h ON hm.household_id = h.household_id
            WHERE h.village_id = $1
        `, [villageId]);

        // 4. ส่งข้อมูลทั้งหมดกลับไปให้หน้า Dashboard
        res.json({
            success: true,
            village_id: villageId,
            stats: {
                target_houses: targetHouses,
                target_population: targetPop,
                total_houses: parseInt(houseResult.rows[0].total_houses) || 0,
                total_population: parseInt(popResult.rows[0].total_population) || 0
            }
        });

    } catch (error) {
        console.error("Dashboard Stats Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงสถิติ' });
    } finally {
        if (client) client.release();
    }
});
// ==========================================
// API 1: ดึงรายชื่อหมู่บ้านตามชื่อตำบล (สำหรับ Dropdown)
// ==========================================
app.get('/api/villages/by-tambon', async (req, res) => {
    const { tambon_name } = req.query;
    if (!tambon_name) return res.json([]);

    try {
        const cleanTambonName = tambon_name.replace('ตำบล', '').replace('ต.', '').trim();

        const result = await pgPool.query(`
            SELECT
                v.village_id,
                v.village_no,
                v.village_name,
                v.headman_account_id,
                v.registration_status,
                v.registered_at,
                (
                    v.headman_account_id IS NOT NULL
                    OR UPPER(COALESCE(v.registration_status, '')) = 'REGISTERED'
                ) AS is_registered
            FROM villages v
            JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            WHERE t.tambon_name_th LIKE $1
            ORDER BY v.village_no ASC
        `, [`%${cleanTambonName}%`]);

        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ==========================================
// API: ดึงรายชื่อหมู่บ้านตาม ID ตำบล (สำหรับแสดงตารางหน้า Master Data)
// ==========================================
app.get('/api/villages/by-tambon-id/:tambonId', async (req, res) => {
    try {
        const { tambonId } = req.params;
        const result = await pgPool.query(`
            SELECT
                village_id,
                village_no,
                village_name,
                headman_account_id,
                registration_status,
                registered_at,
                (
                    headman_account_id IS NOT NULL
                    OR UPPER(COALESCE(registration_status, '')) = 'REGISTERED'
                ) AS is_registered
            FROM villages
            WHERE tambon_id = $1
            ORDER BY village_no ASC
        `, [tambonId]);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});


// -------------------------------------------------------------------------
// [NUMBER-01] ตัวคัดกรองเลข 10 หลักแบบเข้มข้น (กันเลขสวยทุกรูปแบบไม่ให้หลุดไปสุ่มฟรี)
// -------------------------------------------------------------------------
function classifyTenDigitNumber(digits) {
    const d = String(digits || '');
    if (!/^\d{10}$/.test(d)) return { isPremium: true, tier: 'INVALID', reason: 'ไม่ใช่เลข 10 หลัก' };

    // 1. VIP: เหมือนกันหมด, เรียง 0-9 / 9-0, คู่เรียง 5 คู่ (1122334455), ซ้ำติดกัน 5 ตัวขึ้นไป, ตอง 3 ชุด
    if (/^(\d)\1{9}$/.test(d)) return { isPremium: true, tier: 'VIP', reason: 'เลขตองสิบ' };
    if (['0123456789', '1234567890', '9876543210'].includes(d)) {
        return { isPremium: true, tier: 'VIP', reason: 'เลขเรียง 10 หลัก' };
    }
    if (/^(\d)\1(\d)\2(\d)\3(\d)\4(\d)\5$/.test(d)) {
        return { isPremium: true, tier: 'VIP', reason: 'เลขคู่ 5 คู่ (AABBCCDDEE)' };
    }
    if (/(\d)\1{4,}/.test(d)) return { isPremium: true, tier: 'VIP', reason: 'เลขซ้ำติดกัน 5 ตัวขึ้นไป' };
    if (/^(\d)\1\1(\d)\2\2(\d)\3\3\d$/.test(d) || /^\d(\d)\1\1(\d)\2\2(\d)\3\3$/.test(d)) {
        return { isPremium: true, tier: 'VIP', reason: 'เลขตอง 3 ชุดติดกัน' };
    }

    // 2. SUPER_NICE (สวยมาก): ตองนำหน้า (111-999), ตองลงท้าย, ซ้ำติดกัน 4 ตัว, สลับคู่ทั้งชุด, ซ้ำครึ่ง
    if (/^(\d)\1\1/.test(d)) return { isPremium: true, tier: 'SUPER_NICE', reason: 'เลขตองนำหน้า (111-999)' };
    if (/(\d)\1\1$/.test(d)) return { isPremium: true, tier: 'SUPER_NICE', reason: 'เลขตองลงท้าย' };
    if (/(\d)\1{3}/.test(d)) return { isPremium: true, tier: 'SUPER_NICE', reason: 'เลขซ้ำติดกัน 4 ตัว' };
    if (/^(\d{2})\1{4}$/.test(d) || /^(\d{5})\1$/.test(d)) {
        return { isPremium: true, tier: 'SUPER_NICE', reason: 'เลขสลับหรือซ้ำชุดใหญ่' };
    }

    // 3. NICE_TIER_2 (สวยรอง): เบิ้ลนำหน้า (11-99), เบิ้ลลงท้าย (00-99), มีตอง, สลับหัว/ท้าย, คู่หัว/ท้าย, กระจก, ใช้เลข <= 4 ตัว, เรียง 4 ตัว
    if (/^(\d)\1/.test(d)) return { isPremium: true, tier: 'NICE_TIER_2', reason: 'เลขเบิ้ลนำหน้า (11-99)' };
    if (/(\d)\1$/.test(d)) return { isPremium: true, tier: 'NICE_TIER_2', reason: 'เลขเบิ้ลลงท้าย (00-99)' };
    if (/(\d)\1{2}/.test(d)) return { isPremium: true, tier: 'NICE_TIER_2', reason: 'มีเลขตองในชุด' };
    if (/^(\d{2})\1/.test(d) || /(\d{2})\1$/.test(d)) {
        return { isPremium: true, tier: 'NICE_TIER_2', reason: 'เลขสลับหัวหรือท้าย (ABAB)' };
    }
    if (/^(\d)\1(\d)\2/.test(d) || /(\d)\1(\d)\2$/.test(d)) {
        return { isPremium: true, tier: 'NICE_TIER_2', reason: 'เลขเบิ้ลคู่หัวหรือท้าย (AABB)' };
    }
    if (d === d.split('').reverse().join('')) return { isPremium: true, tier: 'NICE_TIER_2', reason: 'เลขกระจก' };
    if (new Set(d.split('')).size <= 4) return { isPremium: true, tier: 'NICE_TIER_2', reason: 'ใช้ตัวเลขน้อย (<= 4 ตัว)' };
    if (/(0123|1234|2345|3456|4567|5678|6789|9876|8765|7654|6543|5432|4321|3210)/.test(d)) {
        return { isPremium: true, tier: 'NICE_TIER_2', reason: 'มีเลขเรียง 4 ตัวติดกัน' };
    }

    // 4. NICE (สวย): มีเลขเบิ้ลตั้งแต่ 2 คู่ขึ้นไป หรือมีชุด 3 หลักซ้ำ
    const pairMatches = d.match(/(\d)\1/g) || [];
    if (pairMatches.length >= 2) return { isPremium: true, tier: 'NICE', reason: 'มีเลขเบิ้ล 2 คู่ขึ้นไป' };
    if (/(\d{3}).*\1/.test(d)) return { isPremium: true, tier: 'NICE', reason: 'มีชุดเลข 3 หลักซ้ำ' };

    // 5. LUCKY (เลขมงคล): มีหรือลงท้ายด้วยชุดเลขมงคลยอดนิยม
    const tail4 = d.slice(-4);
    const tail3 = d.slice(-3);
    const tail2 = d.slice(-2);
    if (['4289', '6395', '2895', '1689', '7895', '1595', '4595'].includes(tail4)) {
        return { isPremium: true, tier: 'LUCKY', reason: 'ลงท้ายเลขมงคล 4 หลัก' };
    }
    if (/(168|789|289|456|656|595|959|428|639)/.test(d) || ['168', '789', '289', '456'].includes(tail3)) {
        return { isPremium: true, tier: 'LUCKY', reason: 'มีชุดเลขมงคล 3 หลัก' };
    }
    if (['99', '88', '59', '95', '65', '56', '45', '54', '24', '42', '36', '63', '15', '51', '19', '91'].includes(tail2)) {
        return { isPremium: true, tier: 'LUCKY', reason: 'ลงท้ายเลขมงคล 2 หลัก' };
    }

    return { isPremium: false, tier: 'NORMAL', reason: 'เลขสุ่มทั่วไปปลอดภัย' };
}

// ฟังก์ชันสุ่มเลข 10 หลักสำหรับผู้ใช้ทั่วไป (รับประกันไม่ชนคลังเลขสวยและไม่ตรงแพทเทิร์นเลขสวย)
async function generateSafeNormalPublicCode() {
    for (let attempt = 0; attempt < 50; attempt++) {
        const digits = String(Math.floor(1000000000 + Math.random() * 8999999999));
        const check = classifyTenDigitNumber(digits);
        if (check.isPremium) continue;

        const code = `BR-${digits}`;
        const dupCheck = await pgPool.query(
            `SELECT 1 FROM wallets WHERE public_code = $1
             UNION ALL
             SELECT 1 FROM premium_account_numbers WHERE public_code = $1
             LIMIT 1`,
            [code]
        );
        if (dupCheck.rows.length === 0) {
            return code;
        }
    }
    throw new Error('ไม่สามารถสุ่มรหัสบัญชีใหม่ได้ กรุณาลองอีกครั้ง');
}

// -------------------------------------------------------------------------
// [NUMBER-02] GET /api/premium-numbers — ดึงรายการเลขสวยที่พร้อมขาย
// -------------------------------------------------------------------------
app.get('/api/premium-numbers', async (req, res) => {
    const tier = String(req.query.tier || 'ALL').toUpperCase();
    const status = String(req.query.status || 'AVAILABLE').toUpperCase();
    try {
        const params = [status];
        let sql = `SELECT * FROM premium_account_numbers WHERE status = $1`;
        if (tier !== 'ALL') {
            params.push(tier);
            sql += ` AND tier = $2`;
        }
        sql += ` ORDER BY price DESC, digits_only ASC LIMIT 200`;

        const result = await pgPool.query(sql, params);
        return res.json({ success: true, numbers: result.rows });
    } catch (err) {
        console.error('[NUMBER-02] GET premium-numbers error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [NUMBER-03] POST /api/admin/premium-numbers/seed-batch — สร้างคลังเลขสวยเข้าตารางจำนวนมากอัตโนมัติ
// -------------------------------------------------------------------------
app.post('/api/admin/premium-numbers/seed-batch', async (req, res) => {
    const items = [];
    const add = (digits, tier, tier_label_th, pattern_note, price) => {
        if (/^\d{10}$/.test(digits)) {
            items.push({ public_code: `BR-${digits}`, digits_only: digits, tier, tier_label_th, pattern_note, price });
        }
    };

    for (let i = 1; i <= 9; i++) {
        add(String(i).repeat(10), 'VIP', 'เลข VIP', `เลข ${i} ล้วน 10 หลัก`, i === 8 || i === 9 ? 250000 : 150000);
    }
    for (let i = 1; i <= 5; i++) {
        const d = `${i}${i}${i + 1}${i + 1}${i + 2}${i + 2}${i + 3}${i + 3}${i + 4}${i + 4}`;
        add(d, 'VIP', 'เลข VIP', `เลขคู่เรียง ${i}${i}-${i + 4}${i + 4}`, 89000);
    }
    for (let i = 1; i <= 7; i++) {
        const d = `${i}${i}${i}${i + 1}${i + 1}${i + 1}${i + 2}${i + 2}${i + 2}9`;
        add(d, 'VIP', 'เลข VIP', `เลขตองเรียง ${i}${i}${i}-${i + 2}${i + 2}${i + 2}`, 79000);
    }

    const nicePairs = ['12', '15', '19', '24', '36', '45', '56', '59', '65', '68', '78', '89', '95', '98'];
    for (const p of nicePairs) {
        add(p.repeat(5), 'SUPER_NICE', 'สวยมาก', `เลขสลับคู่ ${p} ซ้ำ 5 รอบ`, 39000);
    }
    for (let a = 1; a <= 9; a++) {
        for (let b = 8; b <= 9; b++) {
            if (a === b) continue;
            add(`${a}${a}${a}${b}${b}${b}${a}${a}${b}${b}`, 'SUPER_NICE', 'สวยมาก', `ตองนำหน้า ${a}${a}${a} สลับ ${b}${b}${b}`, 29000);
        }
    }

    for (let a = 1; a <= 9; a++) {
        add(`${a}${a}00${a}${a}00${a}${a}`, 'NICE_TIER_2', 'สวยรอง', `เบิ้ลนำหน้า ${a}${a} สลับ 00`, 15900);
        add(`${a}${a}8899${a}${a}88`, 'NICE_TIER_2', 'สวยรอง', `เบิ้ลนำหน้า ${a}${a} คู่มงคล 8899`, 14900);
        add(`${a}${a}123456${a}${a}`, 'NICE_TIER_2', 'สวยรอง', `เบิ้ลหัวท้าย ${a}${a} กลางเรียง`, 12900);
    }

    for (let a = 1; a <= 9; a++) {
        add(`${a}${a}${a}0001689`, 'NICE', 'สวย', `ตองนำหน้า ${a}${a}${a} ลงท้าย 1689`, 5900);
        add(`${a}${a}${a}2026888`, 'NICE', 'สวย', `ตองนำหน้า ${a}${a}${a} ลงท้าย 888`, 4900);
        add(`${a}${a}${a}2026999`, 'NICE', 'สวย', `ตองนำหน้า ${a}${a}${a} ลงท้าย 999`, 5500);
    }

    const luckyPrefixes = ['19', '24', '45', '56', '59', '65', '78', '89', '95', '99'];
    for (const lp of luckyPrefixes) {
        add(`${lp}20264289`, 'LUCKY', 'เลขมงคล', `นำหน้า ${lp} ลงท้ายมังกร 4289`, 2999);
        add(`${lp}20266395`, 'LUCKY', 'เลขมงคล', `นำหน้า ${lp} ลงท้ายเสน่ห์ 6395`, 2599);
        add(`${lp}20261689`, 'LUCKY', 'เลขมงคล', `นำหน้า ${lp} ลงท้ายฮกลกซิ่ว 1689`, 2999);
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        let inserted = 0;
        for (const it of items) {
            const used = await client.query(`SELECT 1 FROM wallets WHERE public_code = $1 LIMIT 1`, [it.public_code]);
            if (used.rows.length > 0) continue;

            const r = await client.query(
                `INSERT INTO premium_account_numbers (
                    public_code, digits_only, tier, tier_label_th, pattern_note, price
                ) VALUES ($1,$2,$3,$4,$5,$6)
                ON CONFLICT (digits_only) DO NOTHING`,
                [it.public_code, it.digits_only, it.tier, it.tier_label_th, it.pattern_note, it.price]
            );
            inserted += r.rowCount;
        }
        await client.query('COMMIT');
        return res.json({ success: true, total_generated: items.length, newly_inserted: inserted });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[NUMBER-03] seed-batch error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// เส้น 1: แปลง ref จากลิงก์เชิญ -> เบอร์โทร + รูปโปรไฟล์ + ที่อยู่เต็มถึงจังหวัด
app.get('/api/referrers/resolve', async (req, res) => {
    const rawRef = String(req.query.ref || '').trim();
    if (!rawRef) {
        return res.status(400).json({ success: false, message: 'ไม่พบรหัสผู้แนะนำ' });
    }

    const client = await pgPool.connect();
    try {
        const digitsOnly = rawRef.replace(/\D/g, '');
        const r = await client.query(`
            SELECT
                ua.account_id,
                ua.username_phone,
                up.first_name,
                up.last_name,
                up.nickname,
                v.village_no,
                v.village_name,
                COALESCE(to_jsonb(v)->>'tambon_name', to_jsonb(v)->>'sub_district', st.tambon_name_th, '') AS sub_district,
                COALESCE(to_jsonb(v)->>'amphure_name', to_jsonb(v)->>'district', sa.amphure_name_th, '') AS district,
                COALESCE(to_jsonb(v)->>'province_name', to_jsonb(v)->>'province', sp.province_name_th, '') AS province,
                cpm.image_url AS profile_image
            FROM user_accounts ua
            LEFT JOIN user_profiles up
                ON up.profile_id::text = ua.profile_id::text
            LEFT JOIN villages v
                ON v.village_id::text = ua.village_id::text
            LEFT JOIN sys_tambons st
                ON st.tambon_id::text = (to_jsonb(v)->>'tambon_id')
            LEFT JOIN sys_amphures sa
                ON sa.amphure_id::text = COALESCE(to_jsonb(v)->>'amphure_id', st.amphure_id::text)
            LEFT JOIN sys_provinces sp
                ON sp.province_id::text = COALESCE(to_jsonb(v)->>'province_id', sa.province_id::text)
            LEFT JOIN LATERAL (
                SELECT image_url
                FROM citizen_profiles_media
                WHERE profile_id::text = ua.profile_id::text
                ORDER BY COALESCE(is_active, false) DESC, uploaded_at DESC NULLS LAST
                LIMIT 1
            ) cpm ON true
            WHERE ua.account_id::text = $1::text
               OR COALESCE(ua.referral_code::text, '') = $1::text
               OR ($2 <> '' AND regexp_replace(COALESCE(ua.username_phone::text, ''), '\\D', '', 'g') = $2)
            LIMIT 1
        `, [rawRef, digitsOnly]);

        if (r.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลผู้แนะนำ' });
        }

        const row = r.rows[0];
        const phone = String(row.username_phone || '').replace(/\D/g, '').slice(0, 10);

        return res.json({
            success: true,
            referrer_phone: phone,
            data: {
                account_id: row.account_id,
                first_name: row.first_name || '',
                last_name: row.last_name || '',
                nickname: row.nickname || '',
                profile_image: row.profile_image || '',
                village_no: row.village_no || '',
                village_name: row.village_name || '',
                sub_district: row.sub_district || '',
                district: row.district || '',
                province: row.province || ''
            }
        });
    } catch (err) {
        console.error('Resolve Referrer Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// เส้น 2: ค้นหาผู้แนะนำจากเบอร์โทร 10 หลัก -> ส่งรูปโปรไฟล์ + ที่อยู่เต็มถึงจังหวัด
app.get('/api/users/referrer/:phone', async (req, res) => {
    const cleanPhone = String(req.params.phone || '').replace(/\D/g, '');
    if (cleanPhone.length !== 10) {
        return res.status(400).json({ success: false, message: 'เบอร์โทรศัพท์ไม่ถูกต้อง' });
    }

    const client = await pgPool.connect();
    try {
        const r = await client.query(`
            SELECT
                ua.account_id,
                ua.username_phone,
                up.first_name,
                up.last_name,
                up.nickname,
                v.village_no,
                v.village_name,
                COALESCE(to_jsonb(v)->>'tambon_name', to_jsonb(v)->>'sub_district', st.tambon_name_th, '') AS sub_district,
                COALESCE(to_jsonb(v)->>'amphure_name', to_jsonb(v)->>'district', sa.amphure_name_th, '') AS district,
                COALESCE(to_jsonb(v)->>'province_name', to_jsonb(v)->>'province', sp.province_name_th, '') AS province,
                cpm.image_url AS profile_image
            FROM user_accounts ua
            LEFT JOIN user_profiles up
                ON up.profile_id::text = ua.profile_id::text
            LEFT JOIN villages v
                ON v.village_id::text = ua.village_id::text
            LEFT JOIN sys_tambons st
                ON st.tambon_id::text = (to_jsonb(v)->>'tambon_id')
            LEFT JOIN sys_amphures sa
                ON sa.amphure_id::text = COALESCE(to_jsonb(v)->>'amphure_id', st.amphure_id::text)
            LEFT JOIN sys_provinces sp
                ON sp.province_id::text = COALESCE(to_jsonb(v)->>'province_id', sa.province_id::text)
            LEFT JOIN LATERAL (
                SELECT image_url
                FROM citizen_profiles_media
                WHERE profile_id::text = ua.profile_id::text
                ORDER BY COALESCE(is_active, false) DESC, uploaded_at DESC NULLS LAST
                LIMIT 1
            ) cpm ON true
            WHERE regexp_replace(COALESCE(ua.username_phone::text, ''), '\\D', '', 'g') = $1
            LIMIT 1
        `, [cleanPhone]);

        if (r.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลเบอร์โทรศัพท์นี้' });
        }

        const row = r.rows[0];
        return res.json({
            success: true,
            data: {
                account_id: row.account_id,
                first_name: row.first_name || '',
                last_name: row.last_name || '',
                nickname: row.nickname || '',
                profile_image: row.profile_image || '',
                village_no: row.village_no || '',
                village_name: row.village_name || '',
                sub_district: row.sub_district || '',
                district: row.district || '',
                province: row.province || ''
            }
        });
    } catch (err) {
        console.error('Check Referrer Phone Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 1. ดึงจังหวัด (เปลี่ยนมาส่งคืน province_code ให้ Frontend)
app.get('/api/sys-provinces', async (req, res) => {
    try {
        const result = await pgPool.query('SELECT province_code, province_name_th FROM sys_provinces ORDER BY province_name_th ASC');
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 2. ดึงอำเภอ (กลับไปใช้ LIKE เหมือนเดิม)
app.get('/api/sys-amphures/:provinceCode', async (req, res) => {
    try {
        const pCode = req.params.provinceCode;
        const result = await pgPool.query(
            'SELECT amphure_code, amphure_name_th FROM sys_amphures WHERE amphure_code LIKE $1 ORDER BY amphure_name_th ASC',
            [`${pCode}%`]
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 3. ดึงตำบล (เชื่อมผ่าน amphure_id รองรับการแยก/ย้ายอำเภอและตำบล 100%)
app.get('/api/sys-tambons/:amphureCode', async (req, res) => {
    try {
        const aCode = req.params.amphureCode;
        const result = await pgPool.query(`
            SELECT t.tambon_id, t.tambon_name_th
            FROM sys_tambons t
            JOIN sys_amphures a ON t.amphure_id = a.amphure_id
            WHERE a.amphure_code = $1
            ORDER BY t.tambon_name_th ASC
        `, [String(aCode)]);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================================
// API: อัปโหลดรูป Profile
// ==========================================
app.post('/api/upload-profile', upload.single('profileImage'), async (req, res) => {
    const client = await pgPool.connect();
    
    try {
        // 1. ตรวจสอบว่ามีไฟล์และข้อมูลครบหรือไม่
        if (!req.file) {
            return res.status(400).json({ error: 'ไม่พบไฟล์รูปภาพ' });
        }

        const accountId = req.body.userId;
        if (!accountId) {
            return res.status(400).json({ error: 'ไม่พบรหัสผู้ใช้งาน' });
        }

        // 2. ค้นหารหัส profile_id จาก account_id
        const userResult = await client.query('SELECT profile_id FROM user_accounts WHERE account_id = $1', [accountId]);
        if (userResult.rows.length === 0) {
            return res.status(404).json({ error: 'ไม่พบผู้ใช้งานในระบบ' });
        }
        const profileId = userResult.rows[0].profile_id;

        // 3. เตรียมไฟล์เพื่อส่งไป Cloudflare Images
        // แปลงไฟล์เป็น Blob เพื่อให้ใช้งานกับ fetch ได้
        const fileBlob = new Blob([req.file.buffer], { type: req.file.mimetype });
        const formData = new FormData();
        formData.append('file', fileBlob, req.file.originalname);

        console.log('กำลังส่งรูปขึ้น Cloudflare...');

        // ยิง API ไปที่ Cloudflare
        const cfResponse = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/images/v1`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.CF_API_TOKEN}`
            },
            body: formData
        });

        const cfData = await cfResponse.json();

        if (!cfData.success) {
            console.error("Cloudflare Error:", cfData.errors);
            return res.status(500).json({ error: 'อัปโหลดขึ้น Cloudflare ไม่สำเร็จ' });
        }

        // Cloudflare จะคืนค่า variants ของรูปภาพกลับมา (ใช้ลิงก์แรก)
        const imageUrl = cfData.result.variants[0];
        console.log('อัปโหลดสำเร็จ Link:', imageUrl);

        // 4. บันทึก URL ลงในฐานข้อมูล Neon
        await client.query('BEGIN'); // เริ่มทำ Transaction

        // 4.1 เปลี่ยนสถานะรูปโปรไฟล์เก่า (ถ้ามี) ให้ปิดการใช้งาน (is_active = false)
        await client.query(
            'UPDATE citizen_profiles_media SET is_active = false WHERE profile_id = $1',
            [profileId]
        );

        // 4.2 เพิ่มรูปโปรไฟล์ใหม่เข้าไป (is_active = true)
        await client.query(
            'INSERT INTO citizen_profiles_media (profile_id, image_url, is_active) VALUES ($1, $2, true)',
            [profileId, imageUrl]
        );

        await client.query('COMMIT'); // ยืนยันการเปลี่ยนแปลงข้อมูล

        // 5. ส่งลิงก์รูปใหม่กลับไปให้หน้าเว็บ (Frontend) แสดงผลทันที
        res.json({ message: 'Upload successful', imageUrl: imageUrl });

    } catch (error) {
        await client.query('ROLLBACK'); // ยกเลิกการอัปเดต DB ถ้ามีอะไรพังกลางคัน
        console.error('Upload Profile Error:', error);
        res.status(500).json({ error: 'เกิดข้อผิดพลาดในระบบ' });
    } finally {
        client.release();
    }
});

// =========================================================================
// 👤 API จัดการโปรไฟล์ผู้ใช้งาน Frontend (ดึง / แก้ไข / ลบรูปแบบ Soft Delete)
// =========================================================================

// 1. ดึงข้อมูลโปรไฟล์ล่าสุดของบัญชีนี้ (รวมถึงรายชื่ออาชีพสำหรับ Dropdown)
app.get('/api/user/profile/:accountId', async (req, res) => {
    const { accountId } = req.params;
    try {
        const [userRes, occRes] = await Promise.all([
            pgPool.query(`
                SELECT 
                    a.account_id, a.username_phone, a.occupation_id, a.household_member_count,
                    a.role, COALESCE(a.tier_code, 'CITIZEN_FREE') AS tier_code,
                    COALESCE(a.community_score, 0) AS community_score,
                    a.referral_code, a.referred_by, a.is_active,
                    p.profile_id, p.first_name, p.last_name, p.nickname, p.dob, p.gender, p.house_no,
                    o.occupation_name,
                    (
                        SELECT cpm.image_url
                        FROM citizen_profiles_media cpm
                        WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true
                        LIMIT 1
                    ) AS user_image,
                    v.village_no, v.village_name,
                    t.tambon_name_th, am.amphure_name_th, pr.province_name_th,
                    hp.first_name AS headman_first_name, hp.last_name AS headman_last_name
                FROM user_accounts a
                LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
                LEFT JOIN sys_occupations o ON a.occupation_id = o.occupation_id
                LEFT JOIN villages v ON a.village_id = v.village_id
                LEFT JOIN user_accounts ha ON v.headman_account_id = ha.account_id
                LEFT JOIN user_profiles hp ON ha.profile_id = hp.profile_id
                LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
                LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
                LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
                WHERE a.account_id = $1
            `, [accountId]),
            pgPool.query(`SELECT occupation_id, occupation_name FROM sys_occupations ORDER BY occupation_name ASC`).catch(() => ({ rows: [] }))
        ]);

        if (userRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลผู้ใช้งาน' });
        }

        res.json({
            success: true,
            data: userRes.rows[0],
            occupations: occRes.rows
        });
    } catch (err) {
        console.error('Get User Profile Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});
// 2. เพิ่ม / แก้ไข / ล้างค่า ข้อมูลส่วนตัวใน user_profiles และ user_accounts
app.put('/api/user/profile/:accountId', async (req, res) => {
    const { accountId } = req.params;
    const {
        first_name, last_name, nickname, dob, gender, house_no,
        occupation_id, household_member_count
    } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const accRes = await client.query(
            `SELECT profile_id FROM user_accounts WHERE account_id = $1`,
            [accountId]
        );
        if (accRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบบัญชีผู้ใช้งาน' });
        }

        const profileId = accRes.rows[0].profile_id;

        if (profileId) {
            await client.query(`
                UPDATE user_profiles
                SET first_name = $1,
                    last_name = $2,
                    nickname = $3,
                    dob = $4,
                    gender = $5,
                    house_no = $6
                WHERE profile_id = $7
            `, [
                first_name ? first_name.trim() : '',
                last_name ? last_name.trim() : '',
                nickname && nickname.trim() ? nickname.trim() : null,
                dob && dob.trim() ? dob.trim() : null,
                gender && gender.trim() ? gender.trim() : null,
                house_no && house_no.trim() ? house_no.trim() : null,
                profileId
            ]);
        }

        const safeMemberCount =
            household_member_count !== undefined &&
            household_member_count !== null &&
            household_member_count !== '' &&
            !Number.isNaN(Number(household_member_count))
                ? Number(household_member_count)
                : 0;

        await client.query(`
            UPDATE user_accounts
            SET occupation_id = $1,
                household_member_count = $2
            WHERE account_id = $3
        `, [
            occupation_id ? Number(occupation_id) : null,
            safeMemberCount,
            accountId
        ]);

        await client.query('COMMIT');
        res.json({ success: true, message: 'บันทึกข้อมูลโปรไฟล์เรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Update User Profile Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// 👥 1. API ดึงรายชื่อผู้ที่เราแนะนำ (Referrals)
// =========================================================================
app.get('/api/user/referrals/:accountId', async (req, res) => {
    const { accountId } = req.params;
    try {
        // หา referral_code และเบอร์โทรของเจ้าของโปรไฟล์ก่อน
        const ownerRes = await pgPool.query(
            `SELECT referral_code, username_phone FROM user_accounts WHERE account_id = $1`,
            [accountId]
        );
        if (ownerRes.rows.length === 0) {
            return res.json({ success: true, data: [] });
        }

        const { referral_code, username_phone } = ownerRes.rows[0];
        const matchValues = [referral_code, username_phone].filter(Boolean);
        if (matchValues.length === 0) {
            return res.json({ success: true, data: [] });
        }

        const refRes = await pgPool.query(`
            SELECT 
                a.account_id,
                a.username_phone,
                COALESCE(a.tier_code, 'CITIZEN_FREE') AS tier_code,
                COALESCE(a.community_score, 0) AS community_score,
                a.created_at,
                p.first_name,
                p.last_name,
                p.nickname,
                v.village_no,
                v.village_name,
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS user_image
            FROM user_accounts a
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            LEFT JOIN villages v ON a.village_id = v.village_id
            WHERE a.referred_by = ANY($1::text[])
              AND a.account_id != $2
            ORDER BY a.created_at DESC NULLS LAST
        `, [matchValues, accountId]);

        res.json({ success: true, data: refRes.rows });
    } catch (err) {
        console.error('Get Referrals Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// 📸 2. API ดึงรายการ My Story ของผู้ใช้งาน
// =========================================================================
app.get('/api/user/stories/:accountId', async (req, res) => {
    const { accountId } = req.params;
    try {
        const result = await pgPool.query(`
            SELECT *
            FROM user_stories
            WHERE account_id = $1 AND is_active = true
            ORDER BY created_at DESC
        `, [accountId]);

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get User Stories Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// 🎬 API ดึงฟีดวิดีโอและโพสต์ชุมชนทั้งหมดสำหรับหน้า /media
// =========================================================================
app.get('/api/media/feed', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    try {
        const result = await pgPool.query(`
            SELECT
                s.*,
                COALESCE(
                    NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''),
                    NULLIF(TRIM(p.nickname), ''),
                    'สมาชิกบ้านเรา'
                ) AS author_name,
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS author_image
            FROM user_stories s
            LEFT JOIN user_accounts a ON s.account_id = a.account_id
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            WHERE COALESCE(s.is_active, true) = true
              AND COALESCE(s.is_hidden, false) = false
              AND s.media_url IS NOT NULL
              AND (
                  COALESCE(s.visibility, 'PUBLIC') IN ('PUBLIC', 'VILLAGE', 'TAMBON', 'AMPHURE', 'PROVINCE')
                  OR ($1 <> '' AND s.account_id::text = $1)
              )
            ORDER BY s.created_at DESC NULLS LAST
            LIMIT 50
        `, [accountId]);

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Media Feed Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});



// =========================================================================
// 🗑️ 4. API ลบ My Story (Soft Delete: is_active = false)
// =========================================================================
app.delete('/api/user/stories/:storyId', async (req, res) => {
    try {
        await pgPool.query(
            `UPDATE user_stories SET is_active = false WHERE story_id = $1`,
            [req.params.storyId]
        );
        res.json({ success: true, message: 'ลบ Story เรียบร้อยแล้ว' });
    } catch (err) {
        console.error('Delete Story Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});



// 3. ลบรูปโปรไฟล์ปัจจุบัน (Soft Delete: ปรับ is_active = false ไม่ลบไฟล์จริง)
app.delete('/api/user/profile-image/:accountId', async (req, res) => {
    const { accountId } = req.params;
    try {
        const accRes = await pgPool.query(
            `SELECT profile_id FROM user_accounts WHERE account_id = $1`,
            [accountId]
        );
        if (accRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบบัญชีผู้ใช้งาน' });
        }

        await pgPool.query(
            `UPDATE citizen_profiles_media SET is_active = false WHERE profile_id = $1`,
            [accRes.rows[0].profile_id]
        );

        res.json({ success: true, message: 'ลบรูปโปรไฟล์เรียบร้อยแล้ว' });
    } catch (err) {
        console.error('Delete Profile Image Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/stories/feed/:viewerId', async (req, res) => {
    const { viewerId } = req.params;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    try {
        const result = await pgPool.query(`
            SELECT 
                s.*,
                p.first_name, p.last_name, p.nickname,
                (
                    SELECT cpm.image_url FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS author_image,
                (SELECT COUNT(*)::int FROM story_likes sl WHERE sl.story_id = s.story_id) AS likes_count,
                EXISTS(SELECT 1 FROM story_likes sl WHERE sl.story_id = s.story_id AND sl.account_id = $1) AS is_liked,
                COALESCE((SELECT ROUND(AVG(stars)::numeric, 1) FROM story_stars ss WHERE ss.story_id = s.story_id), 0) AS avg_stars,
                COALESCE((SELECT SUM(stars)::int FROM story_stars ss WHERE ss.story_id = s.story_id), 0) AS total_stars,
                COALESCE((SELECT stars FROM story_stars ss WHERE ss.story_id = s.story_id AND ss.account_id = $1), 0) AS my_stars,
                (SELECT COUNT(*)::int FROM story_comments sc WHERE sc.story_id = s.story_id AND COALESCE(sc.is_active, true) = true) AS comments_count,
                EXISTS(SELECT 1 FROM user_follows uf WHERE uf.follower_id = $1 AND uf.following_id = s.account_id) AS is_following
            FROM user_stories s
            JOIN user_accounts a ON s.account_id = a.account_id
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            WHERE s.is_active = true
              AND COALESCE(s.is_hidden, false) = false
              AND (s.visibility != 'PRIVATE' OR s.account_id = $1)
              AND NOT EXISTS (
                  SELECT 1 FROM user_blocks ub
                  WHERE ub.blocker_id = s.account_id AND ub.blocked_id = $1
              )
            ORDER BY s.created_at DESC
            LIMIT $2 OFFSET $3
        `, [viewerId, limit, offset]);

        const authorsMap = new Map();
        for (const row of result.rows) {
            if (!authorsMap.has(row.account_id)) {
                authorsMap.set(row.account_id, {
                    account_id: row.account_id,
                    full_name: `${row.first_name || ''} ${row.last_name || ''}`.trim() || 'ผู้ใช้งาน',
                    nickname: row.nickname || '',
                    author_image: row.author_image || '/profile-img.jpg',
                    is_following: row.is_following,
                    stories: []
                });
            }
            authorsMap.get(row.account_id).stories.push(row);
        }

        res.json({ success: true, data: Array.from(authorsMap.values()) });
    } catch (err) {
        console.error('Get Stories Feed Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. เพิ่มยอดคนดู (+1 View)
app.post('/api/stories/:storyId/view', async (req, res) => {
    try {
        await pgPool.query(`UPDATE user_stories SET views_count = COALESCE(views_count, 0) + 1 WHERE story_id = $1`, [req.params.storyId]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. กดถูกใจ / ยกเลิกถูกใจ (Toggle Like)
app.post('/api/stories/:storyId/like', async (req, res) => {
    const { account_id } = req.body;
    const { storyId } = req.params;
    try {
        const exists = await pgPool.query(`SELECT 1 FROM story_likes WHERE story_id = $1 AND account_id = $2`, [storyId, account_id]);
        let liked = false;
        if (exists.rows.length > 0) {
            await pgPool.query(`DELETE FROM story_likes WHERE story_id = $1 AND account_id = $2`, [storyId, account_id]);
        } else {
            await pgPool.query(`INSERT INTO story_likes (story_id, account_id) VALUES ($1, $2)`, [storyId, account_id]);
            liked = true;
        }
        const countRes = await pgPool.query(`SELECT COUNT(*)::int AS cnt FROM story_likes WHERE story_id = $1`, [storyId]);
        res.json({ success: true, liked, likes_count: countRes.rows[0].cnt });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 4. ให้ดาว 1-7 ดาว
app.post('/api/stories/:storyId/star', async (req, res) => {
    const { account_id, stars } = req.body;
    const { storyId } = req.params;
    const starVal = Math.min(7, Math.max(1, Number(stars) || 1));
    try {
        await pgPool.query(`
            INSERT INTO story_stars (story_id, account_id, stars, updated_at)
            VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
            ON CONFLICT (story_id, account_id)
            DO UPDATE SET stars = EXCLUDED.stars, updated_at = CURRENT_TIMESTAMP
        `, [storyId, account_id, starVal]);

        const statRes = await pgPool.query(`
            SELECT COALESCE(ROUND(AVG(stars)::numeric, 1), 0) AS avg_stars,
                   COALESCE(SUM(stars)::int, 0) AS total_stars
            FROM story_stars WHERE story_id = $1
        `, [storyId]);

        res.json({ success: true, my_stars: starVal, ...statRes.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 5. เพิ่มยอดแชร์ (+1 Share)
app.post('/api/stories/:storyId/share', async (req, res) => {
    try {
        const result = await pgPool.query(
            `UPDATE user_stories SET shares_count = COALESCE(shares_count, 0) + 1 WHERE story_id = $1 RETURNING shares_count`,
            [req.params.storyId]
        );
        res.json({ success: true, shares_count: result.rows[0]?.shares_count || 0 });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// =========================================================================
// 💬 3. API คอมเมนต์ (ดึงเฉพาะ is_active=true / ตอบกลับ / ลบ Soft Delete / บล็อก)
// =========================================================================
app.get('/api/stories/:storyId/comments', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT c.comment_id, c.account_id, c.parent_comment_id, c.comment_text, c.created_at,
                   p.first_name, p.last_name, p.nickname,
                   (SELECT cpm.image_url FROM citizen_profiles_media cpm WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true LIMIT 1) AS user_image
            FROM story_comments c
            JOIN user_accounts a ON c.account_id = a.account_id
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            WHERE c.story_id = $1 AND COALESCE(c.is_active, true) = true
            ORDER BY c.created_at ASC
        `, [req.params.storyId]);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/stories/:storyId/comments', async (req, res) => {
    const { account_id, comment_text, parent_comment_id } = req.body;
    const { storyId } = req.params;
    if (!comment_text || !comment_text.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาพิมพ์ข้อความคอมเมนต์' });
    }
    try {
        // 1. เช็กเจ้าของโพสต์และตรวจสอบการบล็อก
        const ownerRes = await pgPool.query(
            `SELECT account_id, COALESCE(title, 'โพสต์ของคุณ') AS story_title FROM user_stories WHERE story_id = $1`,
            [storyId]
        );
        if (ownerRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบโพสต์นี้' });
        }
        const storyOwnerId = ownerRes.rows[0].account_id;
        const storyTitle = ownerRes.rows[0].story_title;

        const blockCheck = await pgPool.query(
            `SELECT 1 FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2`,
            [storyOwnerId, account_id]
        );
        if (blockCheck.rows.length > 0) {
            return res.status(403).json({ success: false, message: 'คุณไม่สามารถแสดงความคิดเห็นในโพสต์นี้ได้' });
        }

        // 2. บันทึกคอมเมนต์ลงฐานข้อมูล
        await pgPool.query(
            `INSERT INTO story_comments (story_id, account_id, parent_comment_id, comment_text, is_active) VALUES ($1, $2, $3, $4, true)`,
            [storyId, account_id, parent_comment_id || null, comment_text.trim()]
        );

        // 3. ดึงชื่อผู้คอมเมนต์เพื่อนำไปสร้างข้อความแจ้งเตือน (และอ่านออกเสียง)
        const senderRes = await pgPool.query(`
            SELECT COALESCE(NULLIF(p.nickname, ''), p.first_name, 'เพื่อนในชุมชน') AS sender_name
            FROM user_accounts a
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            WHERE a.account_id = $1
        `, [account_id]);
        const senderName = senderRes.rows[0]?.sender_name || 'เพื่อนในชุมชน';
        const cleanText = comment_text.trim().slice(0, 80);

        const notifiedUsers = new Set();

        // 4. กรณีเป็นการ "ตอบกลับคอมเมนต์" → แจ้งเตือนเจ้าของคอมเมนต์ต้นทาง
        if (parent_comment_id) {
            const parentRes = await pgPool.query(
                `SELECT account_id FROM story_comments WHERE comment_id = $1`,
                [parent_comment_id]
            );
            const parentAuthorId = parentRes.rows[0]?.account_id;
            if (parentAuthorId && String(parentAuthorId) !== String(account_id)) {
                await pgPool.query(`
                    INSERT INTO user_notifications (recipient_id, sender_id, type, reference_id, title, message)
                    VALUES ($1, $2, 'STORY_REPLY', $3, $4, $5)
                `, [
                    parentAuthorId,
                    account_id,
                    storyId,
                    `${senderName} ตอบกลับคอมเมนต์ของคุณ`,
                    `${senderName} ตอบกลับคุณว่า ${cleanText}`
                ]);
                notifiedUsers.add(String(parentAuthorId));
            }
        }

        // 5. แจ้งเตือนเจ้าของโพสต์ (ถ้าไม่ใช่คนคอมเมนต์เอง และยังไม่ถูกแจ้งเตือนในข้อ 4)
        if (String(storyOwnerId) !== String(account_id) && !notifiedUsers.has(String(storyOwnerId))) {
            await pgPool.query(`
                INSERT INTO user_notifications (recipient_id, sender_id, type, reference_id, title, message)
                VALUES ($1, $2, 'STORY_COMMENT', $3, $4, $5)
            `, [
                storyOwnerId,
                account_id,
                storyId,
                `${senderName} คอมเมนต์ใน "${storyTitle}"`,
                `${senderName} แสดงความคิดเห็นว่า ${cleanText}`
            ]);
        }

        res.json({ success: true });
    } catch (err) {
        console.error('Post Comment Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// =========================================================================
// 🔔 API ระบบแจ้งเตือน (ดึงรายการ / อ่านแล้ว 1 รายการ / อ่านแล้วทั้งหมด)
// =========================================================================
app.get('/api/notifications/:accountId', async (req, res) => {
    const { accountId } = req.params;
    try {
        const result = await pgPool.query(`
            SELECT n.*,
                   (
                       SELECT cpm.image_url FROM citizen_profiles_media cpm
                       JOIN user_accounts a ON cpm.profile_id = a.profile_id
                       WHERE a.account_id = n.sender_id AND cpm.is_active = true
                       LIMIT 1
                   ) AS sender_image
            FROM user_notifications n
            WHERE n.recipient_id = $1
            ORDER BY n.created_at DESC
            LIMIT 30
        `, [accountId]);

        const unreadCount = result.rows.filter((r) => !r.is_read).length;
        res.json({ success: true, unread_count: unreadCount, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.patch('/api/notifications/:notificationId/read', async (req, res) => {
    try {
        await pgPool.query(
            `UPDATE user_notifications SET is_read = true WHERE notification_id = $1`,
            [req.params.notificationId]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.patch('/api/notifications/read-all/:accountId', async (req, res) => {
    try {
        await pgPool.query(
            `UPDATE user_notifications SET is_read = true WHERE recipient_id = $1 AND is_read = false`,
            [req.params.accountId]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ลบคอมเมนต์แบบ Soft Delete (ไม่ลบจริง)
app.patch('/api/stories/comments/:commentId/delete', async (req, res) => {
    try {
        await pgPool.query(`UPDATE story_comments SET is_active = false WHERE comment_id = $1`, [req.params.commentId]);
        res.json({ success: true, message: 'ซ่อน/ลบคอมเมนต์เรียบร้อยแล้ว' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// บล็อกผู้ใช้งาน
app.post('/api/users/block', async (req, res) => {
    const { blocker_id, blocked_id } = req.body;
    if (!blocker_id || !blocked_id || String(blocker_id) === String(blocked_id)) {
        return res.status(400).json({ success: false, message: 'ไม่สามารถบล็อกตัวเองได้' });
    }
    try {
        await pgPool.query(
            `INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [blocker_id, blocked_id]
        );
        res.json({ success: true, message: 'บล็อกผู้ใช้งานนี้เรียบร้อยแล้ว' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


app.post('/api/user/stories', upload.fields([
    { name: 'storyMedia', maxCount: 1 },
    { name: 'coverImage', maxCount: 1 }
]), async (req, res) => {
    const {
        account_id, village_id, title, description,
        overlay_text, text_color, text_size, text_x, text_y, bg_blur, visibility
    } = req.body;

    const mediaFile = req.files?.storyMedia?.[0];
    const coverFile = req.files?.coverImage?.[0];

    if (!account_id || !mediaFile) {
        return res.status(400).json({ success: false, message: 'กรุณาเลือกไฟล์รูปภาพหรือวิดีโอ' });
    }

    const toNum = (v, def) => (v !== undefined && v !== null && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : def);

    try {
        const isVideo = mediaFile.mimetype.startsWith('video/');
        let mediaUrl = '';
        let coverUrl = null;

        const fileBlob = new Blob([mediaFile.buffer], { type: mediaFile.mimetype });
        const formData = new FormData();
        formData.append('file', fileBlob, mediaFile.originalname);

        if (!isVideo) {
            const cfRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/images/v1`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${process.env.CF_API_TOKEN}` },
                body: formData
            });
            const cfData = await cfRes.json();
            if (!cfData.success) return res.status(500).json({ success: false, message: 'อัปโหลดรูปไม่สำเร็จ' });
            mediaUrl = cfData.result.variants[0];
        } else {
            const cfRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/stream`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${process.env.CF_API_TOKEN}` },
                body: formData
            });
            const cfData = await cfRes.json();
            if (!cfData.success || !cfData.result?.preview) {
                return res.status(400).json({ success: false, message: 'ระบบยังไม่รองรับวิดีโอโดยตรง (กรุณาเปิด Cloudflare Stream หรือใช้รูปภาพ)' });
            }
            mediaUrl = cfData.result.preview;
        }

        if (coverFile) {
            const coverBlob = new Blob([coverFile.buffer], { type: coverFile.mimetype });
            const coverFd = new FormData();
            coverFd.append('file', coverBlob, coverFile.originalname);
            const cfCoverRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/images/v1`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${process.env.CF_API_TOKEN}` },
                body: coverFd
            });
            const cfCoverData = await cfCoverRes.json();
            if (cfCoverData.success) coverUrl = cfCoverData.result.variants[0];
        }

        const insertRes = await pgPool.query(`
            INSERT INTO user_stories (
                account_id, village_id, media_type, media_url, cover_url,
                title, description, overlay_text, text_color, text_size,
                text_x, text_y, bg_blur, visibility, is_hidden, is_active
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, false, true)
            RETURNING *
        `, [
            account_id,
            village_id || null,
            isVideo ? 'VIDEO' : 'IMAGE',
            mediaUrl,
            coverUrl,
            title ? title.trim() : null,
            description ? description.trim() : null,
            overlay_text ? overlay_text.trim() : null,
            text_color || '#ffffff',
            toNum(text_size, 22),
            toNum(text_x, 50),
            toNum(text_y, 50),
            toNum(bg_blur, 0),
            visibility || 'PUBLIC'
        ]);

        res.json({ success: true, message: 'โพสต์ Story สำเร็จ!', data: insertRes.rows[0] });
    } catch (err) {
        console.error('Create Story Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// แก้ไขโพสต์ (หัวข้อ, คำอธิบาย, ข้อความบนภาพ, สี, ขนาด, เบลอ, ความเป็นส่วนตัว)
app.put('/api/user/stories/:storyId', async (req, res) => {
    const { title, description, overlay_text, text_color, text_size, text_x, text_y, bg_blur, visibility } = req.body;
    const toNum = (v, def) => (v !== undefined && v !== null && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : def);

    try {
        const result = await pgPool.query(`
            UPDATE user_stories
            SET title = $1,
                description = $2,
                overlay_text = $3,
                text_color = $4,
                text_size = $5,
                text_x = $6,
                text_y = $7,
                bg_blur = $8,
                visibility = $9
            WHERE story_id = $10
            RETURNING *
        `, [
            title ? title.trim() : null,
            description ? description.trim() : null,
            overlay_text ? overlay_text.trim() : null,
            text_color || '#ffffff',
            toNum(text_size, 22),
            toNum(text_x, 50),
            toNum(text_y, 50),
            toNum(bg_blur, 0),
            visibility || 'PUBLIC',
            req.params.storyId
        ]);
        res.json({ success: true, message: 'แก้ไขโพสต์เรียบร้อยแล้ว', data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// 7. กดติดตาม / เลิกติดตาม (Toggle Follow)
app.post('/api/users/follow', async (req, res) => {
    const { follower_id, following_id } = req.body;
    if (!follower_id || !following_id || follower_id === following_id) {
        return res.status(400).json({ success: false, message: 'ไม่สามารถติดตามตัวเองได้' });
    }
    try {
        const exists = await pgPool.query(
            `SELECT 1 FROM user_follows WHERE follower_id = $1 AND following_id = $2`,
            [follower_id, following_id]
        );
        let is_following = false;
        if (exists.rows.length > 0) {
            await pgPool.query(`DELETE FROM user_follows WHERE follower_id = $1 AND following_id = $2`, [follower_id, following_id]);
        } else {
            await pgPool.query(`INSERT INTO user_follows (follower_id, following_id) VALUES ($1, $2)`, [follower_id, following_id]);
            is_following = true;
        }
        res.json({ success: true, is_following });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// API สำหรับขอค่ารัศมีการแสดงผลตามพิกัดปัจจุบัน
app.post('/api/get-display-radius', async (req, res) => {
    const { lat, lng } = req.body;
    if (lat === undefined || lng === undefined || lat === '' || lng === '') {
        return res.json({ success: true, radius: 50 });
    }
    try {
        const query = `
            SELECT display_radius_km 
            FROM service_zones 
            WHERE is_default = FALSE 
            AND (6371 * acos(
                LEAST(1, GREATEST(-1,
                    cos(radians($1)) * cos(radians(center_lat)) * cos(radians(center_lng) - radians($2))
                    + sin(radians($1)) * sin(radians(center_lat))
                ))
            )) <= zone_coverage_km
            ORDER BY zone_coverage_km ASC 
            LIMIT 1;
        `;
        const result = await pgPool.query(query, [Number(lat), Number(lng)]);

        if (result.rows.length > 0) {
            res.json({ success: true, radius: result.rows[0].display_radius_km });
        } else {
            const defaultZone = await pgPool.query("SELECT display_radius_km FROM service_zones WHERE is_default = TRUE LIMIT 1");
            res.json({ success: true, radius: defaultZone.rows[0]?.display_radius_km || 50 });
        }
    } catch (err) {
        console.error("Error getting radius:", err.message);
        res.status(500).json({ success: false, radius: 50 });
    }
});


// ==========================================
// API สำหรับบันทึกพิกัดแผนที่ (วางไว้รวมกับ Route อื่นๆ)
// ==========================================
app.post('/api/save-location', async (req, res) => {
    try {
        // รับค่าที่หน้าบ้าน (React) ส่งมา
        const { user_id, label, latitude, longitude } = req.body;
        
        // บันทึกลงตาราง user_addresses
        // 🌟 สังเกตว่าใช้ pgPool.query ตามชื่อตัวแปรในไฟล์ของคุณ
        const newLocation = await pgPool.query(
            "INSERT INTO user_addresses (user_id, label, latitude, longitude) VALUES ($1, $2, $3, $4) RETURNING *",
            [user_id, label, latitude, longitude]
        );

        // ส่งผลลัพธ์กลับไปบอกหน้าบ้าน
        res.json({ success: true, data: newLocation.rows[0] });
    } catch (err) {
        console.error("Error saving location:", err.message);
        res.status(500).json({ success: false, error: "Database Error" });
    }
});



// ==========================================
// สร้าง Route ทดสอบ 
// ==========================================

app.get('/api/test', async (req, res) => {
    try {
        const result = await pgPool.query('SELECT NOW()');
        res.json({ message: "เชื่อมต่อฐานข้อมูลสำเร็จ!", time: result.rows[0].now });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "การเชื่อมต่อฐานข้อมูลผิดพลาด" });
    }
});

app.get('/api/sys-menus', async (req, res) => {
    try {
        const query = `
            SELECT * FROM sys_menus 
            WHERE is_active = true 
            ORDER BY display_order ASC, menu_id ASC
        `;
        const result = await pgPool.query(query);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error("Error fetching menus:", error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ==========================================
// API สำหรับระบบเลือกพื้นที่ (Dropdown)
// ==========================================

// 1. ดึงรายชื่อประเทศทั้งหมด
app.get('/api/countries', async (req, res) => {
    try {
        const result = await pgPool.query('SELECT * FROM sys_countries WHERE is_active = true ORDER BY country_name_th ASC');
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูลประเทศ' });
    }
});

// 2. ดึงรายชื่อจังหวัดตามรหัสประเทศ (เช่น /api/provinces?country_id=1)
app.get('/api/provinces', async (req, res) => {
    const { country_id } = req.query;
    if (!country_id) return res.status(400).json({ error: 'กรุณาระบุ country_id' });

    try {
        const result = await pgPool.query(
            'SELECT * FROM sys_provinces WHERE country_id = $1 ORDER BY province_name_th ASC',
            [country_id]
        );
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูลจังหวัด' });
    }
});

// 3. ดึงรายชื่ออำเภอตามรหัสจังหวัด (เช่น /api/amphures?province_id=10)
app.get('/api/amphures', async (req, res) => {
    const { province_id } = req.query;
    if (!province_id) return res.status(400).json({ error: 'กรุณาระบุ province_id' });

    try {
        const result = await pgPool.query(
            'SELECT * FROM sys_amphures WHERE province_id = $1 ORDER BY amphure_name_th ASC',
            [province_id]
        );
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูลอำเภอ' });
    }
});

// 4. ดึงรายชื่อตำบลและรหัสไปรษณีย์ตามรหัสอำเภอ (เช่น /api/tambons?amphure_id=1001)
app.get('/api/tambons', async (req, res) => {
    const { amphure_id } = req.query;
    if (!amphure_id) return res.status(400).json({ error: 'กรุณาระบุ amphure_id' });

    try {
        const result = await pgPool.query(
            'SELECT * FROM sys_tambons WHERE amphure_id = $1 ORDER BY tambon_name_th ASC',
            [amphure_id]
        );
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูลตำบล' });
    }
});

app.get('/api/menus', async (req, res) => {
  // เรียกใช้ตัวเชื่อมต่อฐานข้อมูลให้เหมือนกับ API อื่นๆ
  const client = await pgPool.connect(); 
  try {
    const result = await client.query(
      'SELECT * FROM sys_menus ORDER BY display_order ASC, menu_id ASC'
    );
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error("Error Fetching Menus:", err);
    res.status(500).json({ success: false, message: "ไม่สามารถดึงข้อมูลได้" });
  } finally {
    // อย่าลืมคืน connection
    client.release();
  }
});
app.post('/api/manage-menu', async (req, res) => {
  const client = await pgPool.connect();
  try {
    const {
      menu_id, menu_name, icon_name, route_path, group_id,
      selected_roles, visibility_rule, required_committee_type
    } = req.body;
    const rolesJson = JSON.stringify(selected_roles || []);
    const visRule = visibility_rule || 'MATRIX';
    const reqComm = required_committee_type || null;
    let result;

    if (menu_id) {
      result = await client.query(
        `UPDATE sys_menus
         SET menu_name = $1, icon_name = $2, route_path = $3, group_id = $4,
             selected_roles = $5, visibility_rule = $6, required_committee_type = $7
         WHERE menu_id = $8 RETURNING *`,
        [menu_name, icon_name, route_path, group_id, rolesJson, visRule, reqComm, menu_id]
      );
    } else {
      result = await client.query(
        `INSERT INTO sys_menus (menu_name, icon_name, route_path, group_id, selected_roles, visibility_rule, required_committee_type, display_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 99) RETURNING *`,
        [menu_name, icon_name, route_path, group_id, rolesJson, visRule, reqComm]
      );
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error("Manage Menu Error:", err);
    res.status(500).json({ success: false, message: "บันทึกไม่ได้" });
  } finally {
    client.release();
  }
});

app.put('/api/menus/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, path, icon, group_id, selected_roles, visibility_rule, required_committee_type } = req.body;
    const result = await pgPool.query(
      `UPDATE sys_menus
       SET menu_name = COALESCE($1, menu_name),
           route_path = COALESCE($2, route_path),
           icon_name = COALESCE($3, icon_name),
           group_id = COALESCE($4, group_id),
           selected_roles = COALESCE($5, selected_roles),
           visibility_rule = COALESCE($6, visibility_rule),
           required_committee_type = $7
       WHERE menu_id = $8
       RETURNING *`,
      [
        name || null,
        path || null,
        icon || null,
        group_id || null,
        selected_roles ? JSON.stringify(selected_roles) : null,
        visibility_rule || null,
        required_committee_type !== undefined ? (required_committee_type || null) : null,
        id
      ]
    );
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "อัปเดตไม่ได้" });
  }
});

// 3. แก้ไขข้อมูลเมนู (PUT)
app.put('/api/menus/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { name, path, icon, group_id, selected_roles } = req.body;
        const result = await pgPool.query(
            `UPDATE sys_menus
             SET menu_name = COALESCE($1, menu_name),
                 route_path = COALESCE($2, route_path),
                 icon_name = COALESCE($3, icon_name),
                 group_id = COALESCE($4, group_id),
                 selected_roles = COALESCE($5, selected_roles)
             WHERE menu_id = $6
             RETURNING *`,
            [
                name || null,
                path || null,
                icon || null,
                group_id || null,
                selected_roles ? JSON.stringify(selected_roles) : null,
                id
            ]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: "อัปเดตไม่ได้" });
    }
});
// 4. ลบเมนู (DELETE)
app.delete('/api/menus/:id', async (req, res) => {
  const client = await pgPool.connect(); // หรือ pool.connect() ตามที่คุณใช้
  try {
    const { id } = req.params;
    // 🛠 ลบข้อมูลโดยอ้างอิงจาก menu_id ให้ตรงกับ Database ของคุณ
    await client.query('DELETE FROM sys_menus WHERE menu_id = $1', [id]);
    res.json({ success: true, message: "ลบสำเร็จ" });
  } catch (err) {
    console.error("Delete Menu Error:", err);
    res.status(500).json({ success: false, message: "ลบไม่ได้" });
  } finally {
    client.release();
  }
});


// =========================================================================
// 🌟 ขั้นตอนที่ 3: ระบบตรวจตัวตน 6 มิติ (Zero-Trust) + กั้นเขต 80,000 หมู่บ้าน
// =========================================================================
const BANRAO_JWT_SECRET = process.env.JWT_SECRET || 'banrao_secret_key';

// 1. ปรับหมดวาระอัตโนมัติ (ปลอดภัย: ไม่ล้างสิทธิ์ตำแหน่งอื่นที่ยัง Active อยู่)
async function syncExpiredPositions(dbClient = pgPool) {
    try {
        const expired = await dbClient.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'EXPIRED',
                end_reason = 'หมดวาระอัตโนมัติตามกำหนด'
            WHERE is_active = true
              AND status = 'ACTIVE'
              AND end_date IS NOT NULL
              AND end_date < CURRENT_DATE
            RETURNING account_id, position_id, role_template_code
        `);

        const touchedAccounts = new Set();
        for (const row of expired.rows) {
            if (!row.account_id) continue;
            // ล้าง headman_account_id เฉพาะกรณีตำแหน่งที่หมดวาระคือผู้ใหญ่บ้านเท่านั้น
            if (row.role_template_code === 'VILLAGE_HEADMAN' || Number(row.position_id) === 6) {
                await dbClient.query(
                    `UPDATE villages SET headman_account_id = NULL WHERE headman_account_id = $1::uuid`,
                    [row.account_id]
                );
            }
            touchedAccounts.add(String(row.account_id));
        }

        for (const accId of touchedAccounts) {
            if (typeof syncUserAccountRoleFromPositions === 'function') {
                await syncUserAccountRoleFromPositions(dbClient, accId);
            }
        }
    } catch (err) {
        console.error('Sync Expired Positions Error:', err.message);
    }
}

// 2. เขียน Audit Log ทุกการ Login / การเข้าถึงที่ถูกปฏิเสธ / การพยายามข้ามหมู่บ้าน
async function writeAccessAuditLog(client, payload) {
    try {
        await client.query(`
            INSERT INTO sys_access_audit_logs (
                account_id, full_name, user_village_id, target_village_id,
                user_role, positions_text, referrer_info, account_status,
                action_name, request_path, access_result, deny_reason, ip_address
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        `, [
            payload.account_id || null,
            payload.full_name || null,
            payload.user_village_id || null,
            payload.target_village_id || null,
            payload.user_role || null,
            payload.positions_text || null,
            payload.referrer_info || null,
            payload.account_status || null,
            payload.action_name || null,
            payload.request_path || null,
            payload.access_result || 'DENIED',
            payload.deny_reason || null,
            payload.ip_address || null
        ]);
    } catch (err) {
        console.error('Write Access Audit Log Error:', err.message);
    }
}
// 3. ถอดรหัสตัวตนจาก JWT Token (รองรับทั้ง BANRAO_JWT_SECRET และ JWT_SECRET เดิม)
function verifyRequestJwt(req) {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    try {
        return jwt.verify(token, BANRAO_JWT_SECRET);
    } catch (err) {
        if (typeof JWT_SECRET !== 'undefined' && JWT_SECRET !== BANRAO_JWT_SECRET) {
            try {
                return jwt.verify(token, JWT_SECRET);
            } catch (_) {
                return null;
            }
        }
        return null;
    }
}

// 4. ตรวจสอบ 6 มิติ + โมดูลที่หมู่บ้านนี้เปิดใช้งานจริง (รองรับ 80,000 หมู่บ้าน)
async function resolveUserSecurityContext(client, accountId) {
    if (!accountId || !isValidUuidV3(accountId)) {
        return { ok: false, code: 401, reason: 'ไม่พบข้อมูลยืนยันตัวตน กรุณาเข้าสู่ระบบใหม่' };
    }

    const accRes = await client.query(`
        SELECT
            a.account_id, a.profile_id, a.username_phone, a.is_active, a.role,
            COALESCE(a.tier_code, 'CITIZEN_FREE') AS tier_code,
            a.village_id, a.referrer_id, a.referred_by, a.referral_code,
            p.first_name, p.last_name, p.citizen_id, p.house_no,
            v.village_no, v.village_name, v.headman_account_id,
            t.tambon_name_th, am.amphure_name_th, pr.province_name_th,
            (
                SELECT cpm.image_url
                FROM citizen_profiles_media cpm
                WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true
                LIMIT 1
            ) AS user_image
        FROM user_accounts a
        LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
        LEFT JOIN villages v ON a.village_id = v.village_id
        LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
        LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
        LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
        WHERE a.account_id = $1::uuid
        LIMIT 1
    `, [accountId]);

    if (accRes.rows.length === 0) {
        return { ok: false, code: 401, reason: 'ไม่พบบัญชีผู้ใช้งานนี้ในระบบ' };
    }

    const u = accRes.rows[0];
    const fullName = `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.username_phone;
    const cleanCid = String(u.citizen_id || '').replace(/\D/g, '');
    const isSuperAdmin = u.username_phone === '0000000000' || String(u.role || '').toUpperCase() === 'SUPER_ADMIN';

    // ตรวจสถานะทะเบียนลูกบ้าน (household_members) — รองรับเลขประจำตัว >= 6 หลัก
    let householdStatus = 'UNLINKED';
    let houseNo = u.house_no || '';
    if (cleanCid.length >= 6 && u.village_id) {
        const hmRes = await client.query(`
            SELECT hm.status, to_jsonb(h) AS h_json
            FROM household_members hm
            JOIN households h ON hm.household_id::text = h.household_id::text
            WHERE h.village_id = $1::uuid
              AND REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g') = $2
            ORDER BY CASE WHEN hm.status = 'ACTIVE' THEN 0 ELSE 1 END, hm.member_id DESC
            LIMIT 1
        `, [u.village_id, cleanCid]).catch(() => ({ rows: [] }));

        if (hmRes.rows.length > 0) {
            householdStatus = String(hmRes.rows[0].status || 'ACTIVE').toUpperCase();
            const hj = hmRes.rows[0].h_json || {};
            houseNo = hj.house_no || hj.house_number || houseNo;
        }
    }

    // ตรวจว่าหมู่บ้านนี้มีระบบประปาหมู่บ้านเปิดใช้งานอยู่จริงหรือไม่ (แยกตาม village_id 100%)
    let villageHasWaterSystem = false;
    if (u.village_id) {
        const wcRes = await client.query(`
            SELECT 1 FROM community_committees
            WHERE village_id = $1::uuid
              AND COALESCE(is_active, true) = true
              AND (
                  committee_type_code = 'WATER'
                  OR committee_name LIKE '%ประปา%'
                  OR committee_name LIKE '%ปะปา%'
              )
            LIMIT 1
        `, [u.village_id]).catch(() => ({ rows: [] }));

        if (wcRes.rows.length > 0) {
            villageHasWaterSystem = true;
        } else {
            const wmVillageRes = await client.query(`
                SELECT 1 FROM water_meters
                WHERE village_id::text = $1::text AND is_active = true
                LIMIT 1
            `, [u.village_id]).catch(() => ({ rows: [] }));
            villageHasWaterSystem = wmVillageRes.rows.length > 0;
        }
    }

    // ตรวจว่าบ้านของบุคคลนี้มีการติดตั้งมิเตอร์น้ำประปาหมู่บ้าน (Active) อยู่จริงหรือไม่
    let hasWaterMeter = false;
    if (villageHasWaterSystem && cleanCid.length >= 6 && u.village_id) {
        const wmRes = await client.query(`
            SELECT 1
            FROM water_meters wm
            JOIN household_members hm ON wm.household_id::text = hm.household_id::text
            WHERE wm.village_id::text = $1::text
              AND wm.is_active = true
              AND hm.status = 'ACTIVE'
              AND REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g') = $2
            LIMIT 1
        `, [u.village_id, cleanCid]).catch(() => ({ rows: [] }));
        hasWaterMeter = wmRes.rows.length > 0;
    }

    const isAccountActive = u.is_active !== false;
    const isHouseholdActive = isSuperAdmin || householdStatus === 'UNLINKED' || householdStatus === 'ACTIVE';

    // ตรวจผู้แนะนำ (Referrer)
    let referrer = null;
    if (u.referrer_id || u.referred_by) {
        const refRes = await client.query(`
            SELECT ra.account_id, ra.username_phone, ra.is_active, rp.first_name, rp.last_name
            FROM user_accounts ra
            LEFT JOIN user_profiles rp ON ra.profile_id = rp.profile_id
            WHERE ($1::uuid IS NOT NULL AND ra.account_id = $1::uuid)
               OR ($2::text IS NOT NULL AND (ra.referral_code = $2::text OR ra.username_phone = $2::text))
            LIMIT 1
        `, [isValidUuidV3(u.referrer_id) ? u.referrer_id : null, u.referred_by || null]).catch(() => ({ rows: [] }));

        if (refRes.rows.length > 0) {
            const r = refRes.rows[0];
            referrer = {
                account_id: r.account_id,
                full_name: `${r.first_name || ''} ${r.last_name || ''}`.trim() || r.username_phone,
                phone: r.username_phone || '-',
                is_active: r.is_active !== false
            };
        } else if (u.referred_by) {
            referrer = { account_id: null, full_name: String(u.referred_by), phone: '-', is_active: true };
        }
    }

    // ดึงเฉพาะตำแหน่งที่ "ผู้ใหญ่บ้านอนุมัติแล้ว (ACTIVE)" + "อยู่ในหมู่บ้านตัวเอง" + "ไม่หมดวาระ"
    const posRes = await client.query(`
        SELECT
            up.id AS user_position_id,
            up.committee_id,
            cc.committee_name,
            cc.committee_type_code,
            up.position_id,
            COALESCE(NULLIF(up.custom_position_title, ''), sp.position_name, 'กรรมการชุมชน') AS display_position_name,
            COALESCE(up.role_template_code, sp.role_template_code, 'COMMITTEE_GENERAL') AS role_template_code,
            rt.template_name_th,
            rt.account_role_level,
            up.start_date,
            up.end_date,
            up.approved_at
        FROM user_positions up
        LEFT JOIN sys_positions sp ON up.position_id = sp.position_id
        LEFT JOIN sys_role_templates rt ON COALESCE(up.role_template_code, sp.role_template_code) = rt.role_template_code
        LEFT JOIN community_committees cc ON up.committee_id = cc.committee_id
        WHERE up.account_id = $1::uuid
          AND up.is_active = true
          AND up.status = 'ACTIVE'
          AND (up.end_date IS NULL OR up.end_date >= CURRENT_DATE)
          AND ($2::uuid IS NULL OR up.village_id IS NULL OR up.village_id = $2::uuid)
        ORDER BY up.approved_at DESC NULLS LAST, up.id DESC
    `, [u.account_id, u.village_id || null]);

    const activePositions = posRes.rows || [];
    const roleTemplateSet = new Set(activePositions.map((p) => p.role_template_code).filter(Boolean));

    const isHeadman = Boolean(
        u.village_id && u.headman_account_id && String(u.headman_account_id) === String(u.account_id)
    );
    if (isSuperAdmin) roleTemplateSet.add('SUPER_ADMIN');
    if (isHeadman) roleTemplateSet.add('VILLAGE_HEADMAN');

    const roleUpper = String(u.role || 'CITIZEN').toUpperCase();
    if (roleUpper === 'HEADMAN') roleTemplateSet.add('VILLAGE_HEADMAN');
    if (roleUpper.includes('ADMIN') && !isSuperAdmin) roleTemplateSet.add('VILLAGE_ADMIN');

    const roleTemplates = Array.from(roleTemplateSet);
    const has = (...codes) => isSuperAdmin || codes.some((c) => roleTemplateSet.has(c));

    // กำหนดสิทธิ์การใช้งาน: โมดูลประปาจะใช้งานได้เฉพาะหมู่บ้านที่เปิดระบบประปาแล้วเท่านั้น
    const canOperate = isAccountActive && isHouseholdActive && (isSuperAdmin || Boolean(u.village_id));
    const canUseWaterModule = canOperate && (isSuperAdmin || villageHasWaterSystem);

    const permissions = {
        can_manage_village_core: canOperate && has('VILLAGE_HEADMAN', 'VILLAGE_ADMIN'),
        can_approve_committees: canOperate && has('VILLAGE_HEADMAN'),
        can_manage_water_users: canUseWaterModule && has('VILLAGE_HEADMAN', 'VILLAGE_ADMIN', 'WATER_PRESIDENT', 'WATER_TREASURER'),
        can_view_water_users: canUseWaterModule && has('VILLAGE_HEADMAN', 'VILLAGE_ADMIN', 'WATER_PRESIDENT', 'WATER_TREASURER'),
        can_record_water_bills: canUseWaterModule && has('VILLAGE_HEADMAN', 'VILLAGE_ADMIN', 'WATER_PRESIDENT', 'WATER_TREASURER', 'WATER_READER'),
        can_manage_water_settings: canUseWaterModule && has('VILLAGE_HEADMAN', 'VILLAGE_ADMIN', 'WATER_PRESIDENT', 'WATER_TREASURER'),
        can_approve_water_rates: canUseWaterModule && has('VILLAGE_HEADMAN', 'WATER_PRESIDENT'),
        can_view_my_water_bills: canUseWaterModule && (isSuperAdmin || hasWaterMeter),
        can_pay_water_bill: canUseWaterModule && (isSuperAdmin || hasWaterMeter || has('VILLAGE_HEADMAN', 'VILLAGE_ADMIN', 'WATER_PRESIDENT', 'WATER_TREASURER', 'WATER_READER')),
        can_manage_places: canOperate && (has('VILLAGE_HEADMAN', 'VILLAGE_ADMIN', 'PLACE_GOV_HEAD', 'PLACE_BIZ_OWNER') || ['BIZ_SHOP', 'BIZ_HOTEL'].includes(u.tier_code))
    };

    let displayPositionName = 'ประชาชนทั่วไป';
    if (isSuperAdmin) displayPositionName = 'Super Admin';
    else if (isHeadman) displayPositionName = 'ผู้ใหญ่บ้าน';
    else if (activePositions.length > 0) displayPositionName = activePositions[0].display_position_name;
    else if (roleUpper.includes('ADMIN')) displayPositionName = 'แอดมินหมู่บ้าน';

    const vName = u.village_name
        ? (u.village_name.startsWith('บ้าน') ? u.village_name : `บ้าน${u.village_name}`)
        : '';
    const villageFullAddress = [
        vName,
        u.village_no ? `หมู่ที่ ${u.village_no}` : '',
        u.tambon_name_th ? `ต.${u.tambon_name_th}` : '',
        u.amphure_name_th ? `อ.${u.amphure_name_th}` : '',
        u.province_name_th ? `จ.${u.province_name_th}` : ''
    ].filter(Boolean).join(' ');

    const ok = isAccountActive && isHouseholdActive && (isSuperAdmin || Boolean(u.village_id));
    const reason = !isAccountActive
        ? 'บัญชีของคุณถูกระงับการใช้งาน (INACTIVE)'
        : !isHouseholdActive
        ? `สถานะทะเบียนลูกบ้านของคุณไม่ปกติ (${householdStatus})`
        : (!isSuperAdmin && !u.village_id)
        ? 'บัญชียังไม่ได้ผูกสังกัดหมู่บ้าน'
        : null;

    return {
        ok,
        code: ok ? 200 : 403,
        reason,
        context: {
            account_id: String(u.account_id),
            username_phone: u.username_phone,
            full_name: fullName,
            user_image: u.user_image || '/profile-img.jpg',
            is_active: isAccountActive && isHouseholdActive,
            account_status: isAccountActive ? 'ACTIVE' : 'INACTIVE',
            household_status: householdStatus,
            village_modules: {
                water: villageHasWaterSystem
            },
            has_water_meter: hasWaterMeter,
            is_super_admin: isSuperAdmin,
            is_headman: isHeadman,
            role: u.role || 'CITIZEN',
            tier_code: u.tier_code,
            display_position_name: displayPositionName,
            role_templates: roleTemplates,
            positions: activePositions,
            village_id: u.village_id ? String(u.village_id) : null,
            village_name: u.village_name || '',
            village_no: u.village_no || '',
            village_full_address: villageFullAddress,
            house_no: houseNo || '-',
            referrer,
            permissions
        }
    };
}
// 5. Middleware กั้นเขตหมู่บ้าน (80,000 หมู่บ้านไม่ปนกัน 100%) + ตรวจสิทธิ์สด + บันทึก Audit Log
function requireVillageGuard(permissionKey, actionName) {
    return async (req, res, next) => {
        const decoded = verifyRequestJwt(req);
        const accountId = decoded?.account_id || req.headers['x-account-id'] || null;
        const requestedVillageId = req.params.villageId || req.body?.village_id || req.query?.village_id || null;
        const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '');

        const client = await pgPool.connect();
        try {
            const check = await resolveUserSecurityContext(client, accountId);
            const ctx = check.context || {};
            const posText = (ctx.positions || []).map((p) => `${p.display_position_name} [${p.role_template_code}]`).join(', ');
            const refText = ctx.referrer ? `${ctx.referrer.full_name} (${ctx.referrer.phone})` : 'ไม่มีผู้แนะนำ';

            if (!check.ok) {
                await writeAccessAuditLog(client, {
                    account_id: accountId,
                    full_name: ctx.full_name,
                    user_village_id: ctx.village_id,
                    target_village_id: requestedVillageId ? String(requestedVillageId) : null,
                    user_role: ctx.role,
                    positions_text: posText,
                    referrer_info: refText,
                    account_status: ctx.account_status || 'UNVERIFIED',
                    action_name: actionName,
                    request_path: req.originalUrl,
                    access_result: 'DENIED',
                    deny_reason: check.reason,
                    ip_address: ip
                });
                return res.status(check.code || 401).json({
                    success: false,
                    code: 'AUTH_OR_STATUS_INVALID',
                    message: check.reason,
                    security_context: ctx
                });
            }

            // กั้นเขตหมู่บ้านเด็ดขาด: ห้ามดูหรือแก้ไขหมู่บ้านอื่น (ยกเว้น Super Admin)
            if (!ctx.is_super_admin && requestedVillageId && String(requestedVillageId) !== String(ctx.village_id)) {
                const reason = 'ไม่อนุญาตให้เข้าถึงข้อมูลต่างหมู่บ้าน (หมู่บ้านใคร หมู่บ้านมัน)';
                await writeAccessAuditLog(client, {
                    account_id: ctx.account_id,
                    full_name: ctx.full_name,
                    user_village_id: ctx.village_id,
                    target_village_id: String(requestedVillageId),
                    user_role: ctx.role,
                    positions_text: posText,
                    referrer_info: refText,
                    account_status: ctx.account_status,
                    action_name: `CROSS_VILLAGE_${actionName}`,
                    request_path: req.originalUrl,
                    access_result: 'DENIED',
                    deny_reason: reason,
                    ip_address: ip
                });
                return res.status(403).json({
                    success: false,
                    code: 'CROSS_VILLAGE_FORBIDDEN',
                    message: reason,
                    security_context: ctx
                });
            }

            // ตรวจสิทธิ์ตามแม่แบบสิทธิ์ที่ได้รับอนุมัติ
            if (permissionKey && !ctx.permissions?.[permissionKey]) {
                const reason = `ตำแหน่งของคุณ (${ctx.display_position_name}) ยังไม่ได้รับสิทธิ์ใช้งานส่วนนี้`;
                await writeAccessAuditLog(client, {
                    account_id: ctx.account_id,
                    full_name: ctx.full_name,
                    user_village_id: ctx.village_id,
                    target_village_id: ctx.village_id,
                    user_role: ctx.role,
                    positions_text: posText,
                    referrer_info: refText,
                    account_status: ctx.account_status,
                    action_name: actionName,
                    request_path: req.originalUrl,
                    access_result: 'DENIED',
                    deny_reason: reason,
                    ip_address: ip
                });
                return res.status(403).json({
                    success: false,
                    code: 'PERMISSION_DENIED',
                    message: reason,
                    security_context: ctx
                });
            }

            // บังคับล็อก village_id และตัวตนเป็นของคน Login เสมอ (ป้องกันปลอมค่าใน Request)
            req.securityContext = ctx;
            if (!ctx.is_super_admin && ctx.village_id) {
                if (req.params.villageId) req.params.villageId = ctx.village_id;
                if (req.body && typeof req.body === 'object' && 'village_id' in req.body) req.body.village_id = ctx.village_id;
            }

            if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
                await writeAccessAuditLog(client, {
                    account_id: ctx.account_id,
                    full_name: ctx.full_name,
                    user_village_id: ctx.village_id,
                    target_village_id: ctx.village_id,
                    user_role: ctx.role,
                    positions_text: posText,
                    referrer_info: refText,
                    account_status: ctx.account_status,
                    action_name: actionName,
                    request_path: req.originalUrl,
                    access_result: 'ALLOWED',
                    deny_reason: null,
                    ip_address: ip
                });
            }

            next();
        } catch (err) {
            console.error('requireVillageGuard Error:', err);
            res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการตรวจสอบสิทธิ์' });
        } finally {
            client.release();
        }
    };
}
// ==========================================
// 🌟 API เข้าสู่ระบบ (Login) - ตรวจ 6 มิติ + กั้นเขต 80,000 หมู่บ้าน + ล็อกอิน 1 เครื่องหลัก/QR
// ==========================================
app.post('/api/login', async (req, res) => {
    const usernameInput = req.body.username || req.body.phone_number;
    const password = req.body.password;
    const appCode = (req.body.app_code || 'BANRAO_WEB').trim().toUpperCase();
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '');

    if (!usernameInput || !password) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกเบอร์โทรศัพท์และรหัสผ่าน' });
    }

    const client = await pgPool.connect();
    try {
        // 1. เคลียร์ตำแหน่งที่หมดวาระอัตโนมัติ
        await syncExpiredPositions(client);

        // 2. ดึงข้อมูลบัญชี โปรไฟล์ และหมู่บ้าน
        const userQuery = await client.query(`
            SELECT
                a.account_id, a.username_phone, a.password_hash, a.occupation_id,
                a.is_active, a.household_member_count, a.role,
                COALESCE(a.tier_code, 'CITIZEN_FREE') AS tier_code,
                p.first_name, p.last_name, p.nickname, p.dob, p.citizen_id, p.gender, p.house_no,
                o.occupation_name,
                (
                    SELECT cpm.image_url FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS user_image,
                (
                    SELECT hcpm.image_url FROM citizen_profiles_media hcpm
                    WHERE hcpm.profile_id = ha.profile_id AND hcpm.is_active = true
                    LIMIT 1
                ) AS headman_image,
                v.village_id, v.village_no, v.village_name, v.headman_lat, v.headman_lng,
                v.headman_account_id,
                v.household_count AS target_household_count,
                v.population_count AS target_population_count,
                (SELECT COUNT(*) FROM households h WHERE h.village_id = v.village_id) AS actual_household_count,
                (SELECT COUNT(*) FROM household_members hm JOIN households hs ON hm.household_id = hs.household_id WHERE hs.village_id = v.village_id) AS actual_population_count,
                hp.first_name AS headman_first_name,
                hp.last_name AS headman_last_name,
                t.tambon_name_th, am.amphure_name_th, pr.province_name_th,
                EXTRACT(YEAR FROM age(CURRENT_DATE, p.dob)) AS age_years,
                EXTRACT(MONTH FROM age(CURRENT_DATE, p.dob)) AS age_months,
                EXTRACT(DAY FROM age(CURRENT_DATE, p.dob)) AS age_days
            FROM user_accounts a
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            LEFT JOIN sys_occupations o ON a.occupation_id = o.occupation_id
            LEFT JOIN villages v ON a.village_id = v.village_id
            LEFT JOIN user_accounts ha ON v.headman_account_id = ha.account_id
            LEFT JOIN user_profiles hp ON ha.profile_id = hp.profile_id
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            WHERE a.username_phone = $1
            LIMIT 1
        `, [usernameInput]);

        if (userQuery.rows.length === 0) {
            return res.status(401).json({ success: false, message: 'เบอร์โทรศัพท์หรือรหัสผ่านไม่ถูกต้อง' });
        }

        const user = userQuery.rows[0];
        const isValidPassword = await bcrypt.compare(password, user.password_hash);
        if (!isValidPassword) {
            return res.status(401).json({ success: false, message: 'เบอร์โทรศัพท์หรือรหัสผ่านไม่ถูกต้อง' });
        }

        // 3. เชื่อมตำแหน่งที่ผู้ใหญ่บ้านอนุมัติไว้ล่วงหน้าจากเลขประจำตัว (เฉพาะหมู่บ้านเดียวกันเท่านั้น!)
        const cleanCid = String(user.citizen_id || '').replace(/\D/g, '');
        if (cleanCid.length >= 6 && user.village_id) {
            const linked = await client.query(`
                UPDATE user_positions
                SET account_id = $1::uuid
                WHERE account_id IS NULL
                  AND village_id = $2::uuid
                  AND REGEXP_REPLACE(COALESCE(citizen_id, ''), '[^0-9]', '', 'g') = $3
                  AND is_active = true
                RETURNING id
            `, [user.account_id, user.village_id, cleanCid]).catch(() => ({ rows: [] }));

            if (linked.rows.length > 0 && typeof syncUserAccountRoleFromPositions === 'function') {
                await syncUserAccountRoleFromPositions(client, user.account_id);
            }
        }

        // 4. ตรวจสอบ 6 มิติ (ตัวตน, Active, หมู่บ้าน, ผู้แนะนำ, ตำแหน่งที่อนุมัติแล้ว, สิทธิ์)
        const secCheck = await resolveUserSecurityContext(client, user.account_id);
        const sec = secCheck.context || {};

        if (!secCheck.ok) {
            await writeAccessAuditLog(client, {
                account_id: user.account_id,
                full_name: sec.full_name,
                user_village_id: sec.village_id,
                target_village_id: sec.village_id,
                user_role: sec.role,
                referrer_info: sec.referrer ? `${sec.referrer.full_name} (${sec.referrer.phone})` : 'ไม่มีผู้แนะนำ',
                account_status: sec.account_status,
                action_name: 'LOGIN',
                request_path: '/api/login',
                access_result: 'DENIED',
                deny_reason: secCheck.reason,
                ip_address: ip
            });
            return res.status(403).json({ success: false, message: secCheck.reason });
        }

        // 5. เช็กกติกาล็อกอิน 1 เครื่องหลัก (คอมฯ บังคับ QR / มือถือเครื่องที่ 2 รอเครื่องหลักยืนยัน)
        const deviceCheck = await handlePasswordLoginDeviceCheck({
            pgPool,
            req,
            accountId: user.account_id
        });

        if (deviceCheck.action !== 'LOGIN_OK') {
            await writeAccessAuditLog(client, {
                account_id: sec.account_id,
                full_name: sec.full_name,
                user_village_id: sec.village_id,
                target_village_id: sec.village_id,
                user_role: sec.role,
                positions_text: (sec.positions || []).map((p) => `${p.display_position_name} [${p.role_template_code}]`).join(', '),
                referrer_info: sec.referrer ? `${sec.referrer.full_name} (${sec.referrer.phone})` : 'ไม่มีผู้แนะนำ',
                account_status: sec.account_status,
                action_name: 'LOGIN',
                request_path: '/api/login',
                access_result: 'DENIED',
                deny_reason: deviceCheck.body?.code || deviceCheck.action,
                ip_address: ip
            });
            return res.status(deviceCheck.httpStatus).json(deviceCheck.body);
        }

        // 6. ดึงสิทธิ์อาชีพเดิม (คงไว้เพื่อรองรับหน้าเดิม)
        let occupationPermissions = [];
        if (user.occupation_id) {
            const permQuery = await client.query(`
                SELECT sp.permission_code
                FROM occupation_permissions op
                JOIN sys_permissions sp ON op.permission_id = sp.permission_id
                WHERE op.occupation_id = $1
            `, [user.occupation_id]).catch(() => ({ rows: [] }));
            occupationPermissions = permQuery.rows.map((r) => r.permission_code);
        }

        const primaryPos = (sec.positions || [])[0] || null;

        // 7. สร้าง JWT Token แบบไม่หมดอายุเอง (ยกเลิกได้เฉพาะตอน Logout หรือถูกเตะออกผ่านตาราง user_sessions)
        const token = jwt.sign(
            {
                account_id: user.account_id,
                app_code: appCode,
                is_super_admin: sec.is_super_admin,
                is_headman: sec.is_headman,
                village_id: sec.village_id,
                tier_code: sec.tier_code,
                role_templates: sec.role_templates,
                position_id: primaryPos?.position_id || null,
                sid: deviceCheck.token
            },
            BANRAO_JWT_SECRET
        );

        // บันทึกประวัติ Login สำเร็จ
        await writeAccessAuditLog(client, {
            account_id: sec.account_id,
            full_name: sec.full_name,
            user_village_id: sec.village_id,
            target_village_id: sec.village_id,
            user_role: sec.role,
            positions_text: (sec.positions || []).map((p) => `${p.display_position_name} [${p.role_template_code}]`).join(', '),
            referrer_info: sec.referrer ? `${sec.referrer.full_name} (${sec.referrer.phone})` : 'ไม่มีผู้แนะนำ',
            account_status: sec.account_status,
            action_name: 'LOGIN',
            request_path: '/api/login',
            access_result: 'ALLOWED',
            deny_reason: null,
            ip_address: ip
        });

        const daysTh = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
        const birthDate = user.dob ? new Date(user.dob) : null;
        const isDummyDate = birthDate && birthDate.getFullYear() === 1900;
        const dayNameTh = (birthDate && !isDummyDate) ? daysTh[birthDate.getDay()] : '-';
        const genderTh = user.gender === 'MALE' ? 'ชาย' : (user.gender === 'FEMALE' ? 'หญิง' : '-');

        const responseData = {
            id: user.account_id,
            account_id: user.account_id,
            username: user.username_phone,
            username_phone: user.username_phone,
            firstName: user.first_name,
            lastName: user.last_name,
            full_name: sec.full_name,
            nickname: user.nickname,
            occupation: user.occupation_name,
            permissions: occupationPermissions,
            role: sec.role,
            tier_code: sec.tier_code,
            village_id: sec.village_id,
            village_no: user.village_no,
            villageName: user.village_name,
            village_full_address: sec.village_full_address,
            headmanName: user.headman_first_name ? `${user.headman_first_name} ${user.headman_last_name}` : null,
            tambonName: user.tambon_name_th,
            amphureName: user.amphure_name_th,
            provinceName: user.province_name_th,
            gender: genderTh,
            birthDayName: dayNameTh,
            age_years: isDummyDate ? '-' : (user.age_years || 0),
            age_months: isDummyDate ? '-' : (user.age_months || 0),
            age_days: isDummyDate ? '-' : (user.age_days || 0),
            house_no: sec.house_no || '-',
            household_member_count: user.household_member_count || 0,
            target_household_count: user.target_household_count || 0,
            target_population_count: user.target_population_count || 0,
            actual_household_count: user.actual_household_count || 0,
            actual_population_count: user.actual_population_count || 0,
            userImage: sec.user_image,
            headmanImage: user.headman_account_id ? (user.headman_image || '/profile-img.jpg') : '/profile-img.jpg',
            app_code: appCode,
            isSuperAdmin: sec.is_super_admin,
            is_super_admin: sec.is_super_admin,
            is_headman: sec.is_headman,
            position_id: primaryPos?.position_id || null,
            position_name: sec.display_position_name,
            role_templates: sec.role_templates,
            positions: sec.positions,
            referrer: sec.referrer,
            security_permissions: sec.permissions
        };

        res.json({
            success: true,
            message: 'เข้าสู่ระบบสำเร็จ',
            token,
            session_token: deviceCheck.token,
            device_type: deviceCheck.device_type,
            is_primary: deviceCheck.is_primary,
            user: responseData,
            userData: responseData
        });
    } catch (error) {
        console.error('Login API Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    } finally {
        client.release();
    }
});


// ตัวช่วยแปลง selected_roles ให้เป็น Array เสมอ (รองรับทั้ง JSONB และ TEXT)
function parseSelectedRoles(raw) {
    if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
        } catch (_) {
            return raw.split(',').map((x) => x.trim()).filter(Boolean);
        }
    }
    return [];
}

// ==========================================
// 🌟 API ดึงเมนู Sidebar แบบ Dynamic ตามสิทธิ์จริง (ยึด resolveUserSecurityContext เดียวกับ /api/login)
// ==========================================
app.get('/api/sidebar-menus/:accountId', async (req, res) => {
    const decoded = verifyRequestJwt(req);
    const targetAccountId = decoded?.account_id || req.params.accountId;

    const client = await pgPool.connect();
    try {
        await syncExpiredPositions(client);

        const secCheck = await resolveUserSecurityContext(client, targetAccountId);
        if (!secCheck.ok) {
            return res.status(secCheck.code || 403).json({
                success: false,
                code: 'ACCOUNT_BLOCKED',
                message: secCheck.reason,
                data: []
            });
        }

        const ctx = secCheck.context;

        // 1. เช็กสถานะจริงแบบเรียลไทม์
        let hasWallet = false;
        let hasShop = false;
        const activeCommitteeTypes = new Set();
        const userPositionsByType = new Map();
        const allUserPositions = new Set();

        if (!ctx.is_super_admin) {
            try {
                const walletRes = await client.query(`
                    SELECT 1 FROM wallets
                    WHERE (account_id::text = $1 OR owner_id::text = $1)
                      AND UPPER(COALESCE(status, '')) = 'ACTIVE'
                    LIMIT 1
                `, [String(targetAccountId)]);
                hasWallet = walletRes.rows.length > 0;
            } catch (e) {
                console.error('Check wallet error:', e.message);
            }

            try {
                const shopRes = await client.query(`
                    SELECT 1 FROM shops s
                    WHERE (
                        to_jsonb(s)->>'account_id' = $1
                        OR to_jsonb(s)->>'owner_id' = $1
                        OR to_jsonb(s)->>'owner_account_id' = $1
                    )
                      AND COALESCE(UPPER(to_jsonb(s)->>'status'), 'ACTIVE') NOT IN ('DELETED', 'REJECTED', 'INACTIVE')
                    LIMIT 1
                `, [String(targetAccountId)]);
                hasShop = shopRes.rows.length > 0;
            } catch (e) {
                console.error('Check shop error:', e.message);
            }

            if (ctx.village_id) {
                try {
                    const commRes = await client.query(`
                        SELECT DISTINCT UPPER(COALESCE(committee_type_code, '')) AS code
                        FROM community_committees
                        WHERE village_id::text = $1 AND is_active = true
                    `, [String(ctx.village_id)]);
                    for (const row of commRes.rows) {
                        if (row.code) activeCommitteeTypes.add(row.code);
                    }
                } catch (e) {
                    console.error('Check community_committees error:', e.message);
                }

                // รองรับข้อมูลผังเก่าใน village_committees (ถ้ามี)
                try {
                    const posRes = await client.query(`
                        SELECT
                            vc.position_name,
                            vc.committee_name,
                            UPPER(COALESCE(cc.committee_type_code, '')) AS committee_type_code
                        FROM village_committees vc
                        LEFT JOIN community_committees cc
                          ON cc.village_id::text = vc.village_id::text
                         AND (cc.committee_id::text = vc.committee_id::text OR cc.committee_name = vc.committee_name)
                        WHERE vc.account_id::text = $1
                          AND vc.village_id::text = $2
                          AND COALESCE(cc.is_active, true) = true
                    `, [String(targetAccountId), String(ctx.village_id)]);

                    for (const row of posRes.rows) {
                        const pos = String(row.position_name || '').trim();
                        const typeCode = String(row.committee_type_code || '').trim().toUpperCase();
                        if (pos) {
                            allUserPositions.add(pos);
                            if (typeCode) {
                                if (!userPositionsByType.has(typeCode)) {
                                    userPositionsByType.set(typeCode, new Set());
                                }
                                userPositionsByType.get(typeCode).add(pos);
                            }
                        }
                    }
                } catch (e) {
                    console.error('Check village_committees error:', e.message);
                }
            }

            // เติมผัง WATER ก่อน (เพื่อให้ผู้ใหญ่บ้านได้รับสิทธิ์ในผังประปาด้วย)
            if (ctx.village_modules?.water) {
                activeCommitteeTypes.add('WATER');
            }

            // ดึงตำแหน่งที่อนุมัติแล้วจาก ctx.positions (แหล่งเดียวกับ /api/login 100%)
            for (const p of (ctx.positions || [])) {
                const posName = String(p.display_position_name || '').trim();
                const typeCode = String(p.committee_type_code || '').trim().toUpperCase();
                if (posName) {
                    allUserPositions.add(posName);
                    if (typeCode) {
                        activeCommitteeTypes.add(typeCode);
                        if (!userPositionsByType.has(typeCode)) {
                            userPositionsByType.set(typeCode, new Set());
                        }
                        userPositionsByType.get(typeCode).add(posName);
                    }
                }
            }

            // ผู้ใหญ่บ้านประจำหมู่บ้าน (เช็กตรงจาก ctx.is_headman ของ /api/login)
            const isHeadman = Boolean(ctx.is_headman) ||
                (Array.isArray(ctx.role_templates) && ctx.role_templates.includes('VILLAGE_HEADMAN'));

            if (isHeadman) {
                allUserPositions.add('ผู้ใหญ่บ้าน');
                activeCommitteeTypes.add('LEADER');
                for (const commCode of activeCommitteeTypes) {
                    if (!userPositionsByType.has(commCode)) {
                        userPositionsByType.set(commCode, new Set());
                    }
                    userPositionsByType.get(commCode).add('ผู้ใหญ่บ้าน');
                }
            }
        }

        // 2. ดึงเมนูทั้งหมด พร้อม visibility_rule และสิทธิ์จาก Matrix เดิม
        let menuRows = [];

        if (ctx.is_super_admin) {
            const mRes = await client.query(`
                SELECT
                    m.menu_id, m.group_id, COALESCE(g.group_name, 'เมนูระบบ') AS group_name,
                    COALESCE(g.display_order, 99) AS group_order,
                    m.menu_name, m.icon_name, COALESCE(m.route_path, m.path) AS route_path,
                    m.display_order,
                    COALESCE(m.visibility_rule, 'MATRIX') AS visibility_rule,
                    m.required_committee_type,
                    m.selected_roles,
                    true AS matrix_can_view,
                    true AS can_view, true AS can_create, true AS can_edit, true AS can_delete, true AS can_approve
                FROM sys_menus m
                LEFT JOIN sys_menu_groups g ON m.group_id = g.group_id
                WHERE m.is_active = true
                  AND COALESCE(NULLIF(m.app_code, ''), 'BANRAO_WEB') = 'BANRAO_WEB'
                  AND COALESCE(m.group_id, 0) NOT IN (10, 11)
                ORDER BY group_order ASC, m.display_order ASC, m.menu_id ASC
            `);
            menuRows = mRes.rows;
        } else {
            const mRes = await client.query(`
                SELECT
                    m.menu_id,
                    m.group_id,
                    COALESCE(g.group_name, 'เมนูทั่วไป') AS group_name,
                    COALESCE(g.display_order, 99) AS group_order,
                    m.menu_name,
                    m.icon_name,
                    COALESCE(m.route_path, m.path) AS route_path,
                    m.display_order,
                    COALESCE(m.visibility_rule, 'MATRIX') AS visibility_rule,
                    m.required_committee_type,
                    m.selected_roles,
                    COALESCE(BOOL_OR(p.can_view), false) AS matrix_can_view,
                    COALESCE(BOOL_OR(p.can_create), false) AS can_create,
                    COALESCE(BOOL_OR(p.can_edit), false) AS can_edit,
                    COALESCE(BOOL_OR(p.can_delete), false) AS can_delete,
                    COALESCE(BOOL_OR(p.can_approve), false) AS can_approve
                FROM sys_menus m
                LEFT JOIN sys_menu_groups g ON m.group_id = g.group_id
                LEFT JOIN sys_menu_permissions p
                  ON p.menu_id = m.menu_id
                 AND p.is_active = true
                 AND p.can_view = true
                 AND (
                     (p.tier_code IS NOT NULL AND p.tier_code = $1)
                     OR (p.role_template_code IS NOT NULL AND p.role_template_code = ANY($2::text[]))
                 )
                WHERE m.is_active = true
                  AND COALESCE(NULLIF(m.app_code, ''), 'BANRAO_WEB') = 'BANRAO_WEB'
                  AND COALESCE(m.group_id, 0) NOT IN (10, 11)
                GROUP BY
                    m.menu_id, m.group_id, g.group_name, g.display_order,
                    m.menu_name, m.icon_name, m.route_path, m.path,
                    m.display_order, m.visibility_rule, m.required_committee_type, m.selected_roles
                ORDER BY group_order ASC, m.display_order ASC, m.menu_id ASC
            `, [ctx.tier_code, ctx.role_templates]);
            menuRows = mRes.rows;
        }

        const groupMap = new Map();
        const permissionsMap = {};
        const seenPaths = new Set();
        const waterEnabled = activeCommitteeTypes.has('WATER');

        for (const r of menuRows) {
            if (!r.route_path) continue;
            if (seenPaths.has(r.route_path)) continue;

            const rule = String(r.visibility_rule || 'MATRIX').toUpperCase();
            const reqCommType = String(r.required_committee_type || '').trim().toUpperCase();

            if (!ctx.is_super_admin) {
                if (rule === 'ALL') {
                    // ทุกคนเห็น (เช่น /profile)
                } else if (rule === 'HAS_WALLET') {
                    if (!hasWallet) continue;
                } else if (rule === 'HAS_SHOP') {
                    if (!hasShop) continue;
                } else if (rule === 'VILLAGE_COMMITTEE_ACTIVE') {
                    if (reqCommType && !activeCommitteeTypes.has(reqCommType)) continue;
                    if (r.route_path === '/my-water-bills' && !ctx.has_water_meter) continue;
                } else if (rule === 'COMMITTEE_ROLE') {
                    if (reqCommType && !activeCommitteeTypes.has(reqCommType)) continue;

                    const allowedRoles = parseSelectedRoles(r.selected_roles);
                    const positionsInTargetComm = reqCommType
                        ? (userPositionsByType.get(reqCommType) || new Set())
                        : allUserPositions;

                    if (positionsInTargetComm.size === 0) continue;
                    if (allowedRoles.length > 0) {
                        const matched = Array.from(positionsInTargetComm).some((pName) =>
                            allowedRoles.includes(pName)
                        );
                        if (!matched) continue;
                    }
                } else {
                    if (!r.matrix_can_view) continue;
                }

                if (['/water-users', '/water-billing', '/my-water-bills'].includes(r.route_path) && !waterEnabled) {
                    continue;
                }
                if (r.route_path === '/my-water-bills' && !ctx.has_water_meter) {
                    continue;
                }
                if (r.route_path === '/register-village' && ctx.village_id) {
                    continue;
                }
            }

            seenPaths.add(r.route_path);

            if (!groupMap.has(r.group_id)) {
                groupMap.set(r.group_id, {
                    group_id: r.group_id,
                    group_name: r.group_name,
                    menus: []
                });
            }
            groupMap.get(r.group_id).menus.push({
                menu_id: r.menu_id,
                name: r.menu_name,
                path: r.route_path,
                icon: r.icon_name
            });

            permissionsMap[r.route_path] = {
                can_view: true,
                can_create: Boolean(r.can_create || rule === 'ALL' || rule === 'HAS_WALLET'),
                can_edit: Boolean(r.can_edit || rule === 'ALL' || rule === 'HAS_WALLET'),
                can_delete: Boolean(r.can_delete),
                can_approve: Boolean(r.can_approve)
            };
        }

        res.json({
            success: true,
            data: Array.from(groupMap.values()),
            permissionsMap,
            securityContext: {
                ...ctx,
                has_wallet: hasWallet,
                active_committee_types: Array.from(activeCommitteeTypes)
            }
        });
    } catch (err) {
        console.error('Get Sidebar Menus Error:', err);
        res.status(500).json({ success: false, message: err.message, data: [] });
    } finally {
        client.release();
    }
});

// API ตรวจสอบตัวตน 6 มิติ (ใช้กับตัวกั้นหน้าเว็บ VillageAccessGuard)
app.get('/api/auth/verify-context', async (req, res) => {
    const decoded = verifyRequestJwt(req);
    const accountId = decoded?.account_id || req.headers['x-account-id'] || null;
    const client = await pgPool.connect();
    try {
        await syncExpiredPositions(client);
        const check = await resolveUserSecurityContext(client, accountId);
        if (!check.ok) {
            return res.status(check.code || 401).json({
                success: false,
                message: check.reason,
                data: check.context || null
            });
        }
        res.json({ success: true, data: check.context });
    } catch (err) {
        console.error('Verify Context Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ==========================================
// API: ดึงรายชื่อตำแหน่งเพื่อไปแสดงเป็น Checkbox (ดึงเฉพาะระดับ VILLAGE)
// ==========================================
app.get('/api/positions', async (req, res) => {
    const client = await pgPool.connect();
    try {
        // ดึงเฉพาะตำแหน่งที่อยู่ในระดับหมู่บ้าน (VILLAGE)
        const result = await client.query(`
            SELECT position_id, position_name 
            FROM sys_positions 
            WHERE position_level = 'VILLAGE' 
            ORDER BY position_id ASC
        `);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Fetch Positions Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูลตำแหน่ง' });
    } finally {
        client.release();
    }
});

// ==========================================
// API: ดึงข้อมูลสถานที่และบริการในชุมชน (Community Places)
// ==========================================
app.get('/api/community-places', async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    try {
        const query = `
            SELECT 
                cp.place_id, 
                cp.place_name, 
                cp.description, 
                cp.cover_image_url, 
                cp.visibility_level, 
                cp.operating_hours, 
                cp.services, 
                cp.is_verified,
                cat.category_name,
                p.first_name AS owner_first_name, 
                p.last_name AS owner_last_name,
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = p.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS owner_image
            FROM community_places cp
            LEFT JOIN sys_place_categories cat ON cp.category_id = cat.category_id
            LEFT JOIN user_accounts a ON cp.owner_account_id = a.account_id
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            WHERE cp.is_active = TRUE
            ORDER BY cp.created_at DESC
            LIMIT $1 OFFSET $2
        `;

        const result = await pgPool.query(query, [limit, offset]);

        const places = result.rows.map(row => ({
            id: row.place_id,
            name: row.place_name,
            category: row.category_name || 'สถานที่ทั่วไป',
            desc: row.description,
            img: row.cover_image_url || 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=600&q=80',
            isOpen: true,
            visibility: row.visibility_level === 'PUBLIC' ? 'สาธารณะ' :
                        row.visibility_level === 'PROVINCE' ? 'ระดับจังหวัด' :
                        row.visibility_level === 'AMPHURE' ? 'ระดับอำเภอ' :
                        row.visibility_level === 'TAMBON' ? 'ระดับตำบล' : 'ระดับหมู่บ้าน',
            services: row.services || [],
            isVerified: row.is_verified,
            owner: {
                name: row.owner_first_name ? `${row.owner_first_name} ${row.owner_last_name}` : 'ผู้ใช้งาน',
                img: row.owner_image || 'https://images.unsplash.com/photo-1472099645785-5658abf4ff4e?w=150&q=80'
            }
        }));

        res.json({ success: true, places });

    } catch (error) {
        console.error('API Community Places Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});


// ==========================================
// API: สร้าง/เพิ่มสถานที่และบริการในชุมชน (Create Place)
// ==========================================
app.post('/api/community-places', async (req, res) => {
    const { 
        category_id, 
        place_name, 
        description, 
        cover_image_url, 
        owner_account_id, 
        address_text, 
        visibility_level, 
        services, 
        operating_hours 
    } = req.body;

    try {
        const insertQuery = `
            INSERT INTO community_places (
                category_id, place_name, description, cover_image_url, 
                owner_account_id, address_text, visibility_level, 
                services, operating_hours, is_verified, is_active
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, false, true
            ) RETURNING place_id;
        `;
        
        // แปลง Array/Object ให้เป็น JSON string 
        const servicesJson = JSON.stringify(services || []);
        const hoursJson = JSON.stringify(operating_hours || {}); // 🌟 ตรงนี้จะรับ JSON วันเวลาจาก Frontend มา

        const result = await pgPool.query(insertQuery, [
            category_id, place_name, description, cover_image_url, 
            owner_account_id, address_text, visibility_level, 
            servicesJson, hoursJson
        ]);

        res.json({ success: true, message: 'เพิ่มข้อมูลสำเร็จ', place_id: result.rows[0].place_id });

    } catch (error) {
        console.error('API Create Place Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

// ==========================================
// API: อัปโหลดรูปภาพขึ้น Cloudflare R2 (ใช้แทน Cloudflare Images)
// ==========================================
app.post('/api/upload-image', (req, res) => {
    upload.single('image')(req, res, async (uploadErr) => {
        if (uploadErr) {
            console.error('[Multer] Upload Error:', uploadErr);
            return res.status(400).json({
                success: false,
                message: `อัปโหลดไฟล์ไม่ผ่าน (${uploadErr.code || uploadErr.message})`
            });
        }

        try {
            if (!req.file) {
                return res.status(400).json({ success: false, message: 'ไม่มีไฟล์รูปภาพถูกส่งมา' });
            }

            // เช็กตัวแปร R2 ใน Railway ให้ครบก่อนอัปโหลด
            const requiredEnvs = ['CF_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME', 'R2_PUBLIC_URL'];
            const missingEnvs = requiredEnvs.filter((k) => !process.env[k]);
            if (missingEnvs.length > 0) {
                return res.status(500).json({
                    success: false,
                    message: `ยังไม่ได้ตั้งค่าตัวแปร R2 ใน Railway: ${missingEnvs.join(', ')}`
                });
            }

            const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
            const pathMod = require('path');
            const cryptoMod = require('crypto');

            const s3 = new S3Client({
                region: 'auto',
                endpoint: `https://${process.env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
                credentials: {
                    accessKeyId: process.env.R2_ACCESS_KEY_ID,
                    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
                }
            });

            const folder = String(req.body?.folder || 'uploads').replace(/[^a-zA-Z0-9_-]/g, '');
            const ext = pathMod.extname(req.file.originalname || '').toLowerCase() || '.jpg';
            const fileName = `${folder}/${Date.now()}-${cryptoMod.randomBytes(6).toString('hex')}${ext}`;

            await s3.send(new PutObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME,
                Key: fileName,
                Body: req.file.buffer,
                ContentType: req.file.mimetype || 'image/jpeg'
            }));

            const publicBase = String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
            return res.json({ success: true, imageUrl: `${publicBase}/${fileName}` });
        } catch (error) {
            console.error('[R2] Upload Error:', error);
            return res.status(500).json({
                success: false,
                message: `อัปโหลดรูปภาพขึ้น R2 ไม่สำเร็จ: ${error.message}`
            });
        }
    });
});

// ==========================================
// API: ดึงข้อมูลสถานที่ของฉัน (My Places)
// ==========================================
app.get('/api/my-places/:accountId', async (req, res) => {
    try {
        const { accountId } = req.params;
        const query = `
            SELECT p.*, c.category_name, c.icon_name
            FROM community_places p
            LEFT JOIN sys_place_categories c ON p.category_id = c.category_id
            WHERE p.owner_account_id = $1
            ORDER BY p.created_at DESC;
        `;
        const result = await pgPool.query(query, [accountId]);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('API My Places Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});


// ==========================================
// API: ดึงข้อมูลสถานที่ 1 รายการ (สำหรับหน้า Edit)
// ==========================================
app.get('/api/community-places/detail/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const query = `SELECT * FROM community_places WHERE place_id = $1;`;
        const result = await pgPool.query(query, [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลสถานที่' });
        }
        res.json({ success: true, data: result.rows[0] });
    } catch (error) {
        console.error('API Get Place Detail Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

// ==========================================
// API: อัปเดตข้อมูลสถานที่ (Edit Place)
// ==========================================
app.put('/api/community-places/:id', async (req, res) => {
    const { id } = req.params;
    const { place_name, description, address_text, visibility_level, services, operating_hours } = req.body;
    
    try {
        const updateQuery = `
            UPDATE community_places 
            SET place_name = $1, description = $2, address_text = $3, 
                visibility_level = $4, services = $5, operating_hours = $6, updated_at = CURRENT_TIMESTAMP
            WHERE place_id = $7 RETURNING *;
        `;
        const servicesJson = JSON.stringify(services || []);
        const hoursJson = JSON.stringify(operating_hours || {});

        await pgPool.query(updateQuery, [
            place_name, description, address_text, visibility_level, servicesJson, hoursJson, id
        ]);
        res.json({ success: true, message: 'อัปเดตข้อมูลสำเร็จ' });
    } catch (error) {
        console.error('API Update Place Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

// ==========================================
// 1. API: ดึง "หมวดหมู่สินค้า" ตามประเภทร้านค้า
// ==========================================
app.get('/api/product-categories/:placeCategoryId', async (req, res) => {
    try {
        const { placeCategoryId } = req.params;
        const query = `SELECT * FROM sys_product_categories WHERE place_category_id = $1 AND is_active = true ORDER BY display_order;`;
        const result = await pgPool.query(query, [placeCategoryId]);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('API Get Product Categories Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

// ==========================================
// 2. API: ดึงรายการสินค้า (อัปเดตให้ JOIN เอาชื่อหมวดหมู่มาด้วย)
// ==========================================
app.get('/api/community-places/:placeId/products', async (req, res) => {
    try {
        const { placeId } = req.params;
        const query = `
            SELECT pp.*, pc.category_name as prod_cat_name 
            FROM place_products pp
            LEFT JOIN sys_product_categories pc ON pp.prod_cat_id = pc.prod_cat_id
            WHERE pp.place_id = $1 
            ORDER BY pp.created_at DESC;
        `;
        const result = await pgPool.query(query, [placeId]);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('API Get Products Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});



// ==========================================
// 3. API: เพิ่มสินค้า (อัปเดตให้รองรับ หมวดหมู่ และ แกลลอรี่ 6 รูป)
// ==========================================
app.post('/api/community-places/:placeId/products', async (req, res) => {
    try {
        const { placeId } = req.params;
        const { product_name, description, price, image_url, prod_cat_id, gallery_urls } = req.body;
        
        const insertQuery = `
            INSERT INTO place_products (place_id, product_name, description, price, image_url, prod_cat_id, gallery_urls)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const result = await pgPool.query(insertQuery, [
            placeId, product_name, description, price || 0, image_url, prod_cat_id || null, JSON.stringify(gallery_urls || [])
        ]);
        res.json({ success: true, message: 'เพิ่มสินค้าสำเร็จ', data: result.rows[0] });
    } catch (error) {
        console.error('API Add Product Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});
// ==========================================
// API: ดึงข้อมูลสถานที่ของฉัน (My Places)  สิ้นสุด
// ==========================================
// ==========================================
// API: ดึงข้อมูลขอบเขตหมู่บ้าน (Boundary) สำหรับแสดงบนแผนที่
// ==========================================
app.get('/api/villages/:villageId', async (req, res) => {
    try {
        const { villageId } = req.params;
        const query = `SELECT * FROM villages WHERE village_id::text = $1::text LIMIT 1;`;
        const result = await pgPool.query(query, [String(villageId)]);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลหมู่บ้าน' });
        }
        res.json({ success: true, data: result.rows[0] });
    } catch (error) {
        console.error('API Get Village Error:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});


// ==========================================
// API: เพิ่มตำแหน่งใหม่ในชุมชน
// ==========================================
app.post('/api/positions', async (req, res) => {
    const { position_name, position_level } = req.body;
    const client = await pgPool.connect();
    try {
        const result = await client.query(
            `INSERT INTO sys_positions (position_name, position_level, department_id) 
             VALUES ($1, $2, 1) RETURNING *`,
            [position_name, position_level || 'VILLAGE']
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (error) {
        console.error("Create Position Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการบันทึกตำแหน่ง' });
    } finally {
        client.release();
    }
});

// ==========================================
// API: แก้ไขตำแหน่ง
// ==========================================
app.put('/api/positions/:id', async (req, res) => {
    const { id } = req.params;
    const { position_name } = req.body;
    const client = await pgPool.connect();
    try {
        const result = await client.query(
            `UPDATE sys_positions SET position_name = $1 WHERE position_id = $2 RETURNING *`,
            [position_name, id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (error) {
        console.error("Update Position Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการแก้ไขตำแหน่ง' });
    } finally {
        client.release();
    }
});

// ==========================================
// API: ดึงรายการเมนูทั้งหมดเพื่อนำไปแสดงในหน้าจัดการเมนู
// ==========================================
app.get('/api/menus', async (req, res) => {
    const client = await pgPool.connect();
    try {
        // ใช้ JSON_AGG เพื่อดึงว่าเมนูนี้มีใคร (position_id) มีสิทธิ์บ้าง ออกมาเป็น Array
        const query = `
            SELECT 
                m.menu_id as id,
                m.menu_name,
                m.icon_name,
                m.route_path,
                m.permission_id,
                COALESCE(
                    array_agg(p.position_id) FILTER (WHERE p.position_id IS NOT NULL), 
                    '{}'
                ) as selected_roles
            FROM sys_menus m
            LEFT JOIN position_permissions pp ON m.permission_id = pp.permission_id
            LEFT JOIN sys_positions p ON pp.position_id = p.position_id
            GROUP BY m.menu_id, m.menu_name, m.icon_name, m.route_path, m.permission_id
            ORDER BY m.display_order ASC, m.menu_id ASC;
        `;
        const result = await client.query(query);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Fetch Menus Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายการเมนู' });
    } finally {
        client.release();
    }
});


// ==========================================
// API: ดึงรายชื่อตำแหน่งเพื่อไปแสดงเป็น Checkbox
// ==========================================
app.get('/api/positions', async (req, res) => {
    const client = await pgPool.connect();
    try {
        // ดึงตำแหน่งที่อยู่ในระดับหมู่บ้าน (VILLAGE) และโครงสร้างพื้นฐาน (INFRASTRUCTURE)
        const result = await client.query(`
            SELECT position_id, position_name 
            FROM sys_positions 
            WHERE position_level IN ('VILLAGE', 'INFRASTRUCTURE')
            ORDER BY position_id ASC
        `);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Fetch Positions Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูลตำแหน่ง' });
    } finally {
        client.release();
    }
});

// ==========================================
// API: ค้นหาข้อมูลลูกบ้านด้วยเลขบัตรประชาชน (ดึงรูปโปรไฟล์จริง + วันเกิด/อายุ)
// ==========================================
app.get('/api/search-citizen/:villageId/:citizenId', async (req, res) => {
    const { villageId, citizenId } = req.params;
    const cleanCitizenId = String(citizenId || '').replace(/[^0-9]/g, '');

    if (!cleanCitizenId || !villageId) {
        return res.status(400).json({ success: false, message: 'ข้อมูลการค้นหาไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        const result = await client.query(`
            SELECT 
                hm.member_id AS account_id,
                hm.first_name, 
                hm.last_name,
                hm.citizen_id,
                to_jsonb(hm) AS hm_json,
                v.village_name,
                t.tambon_name_th,
                am.amphure_name_th,
                pr.province_name_th,
                hm.relationship AS responsibilities
            FROM household_members hm
            INNER JOIN households h ON hm.household_id = h.household_id
            LEFT JOIN villages v ON h.village_id::TEXT = v.village_id::TEXT
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            WHERE REGEXP_REPLACE(COALESCE(hm.citizen_id::TEXT, ''), '[^0-9]', '', 'g') = $1 
              AND h.village_id::TEXT = $2::TEXT
              AND hm.status = 'ACTIVE'
            LIMIT 1
        `, [cleanCitizenId, String(villageId)]);

        if (result.rows.length === 0) {
            const checkOtherVillage = await client.query(
                `SELECT member_id FROM household_members WHERE REGEXP_REPLACE(COALESCE(citizen_id::TEXT, ''), '[^0-9]', '', 'g') = $1 AND status = 'ACTIVE' LIMIT 1`,
                [cleanCitizenId]
            );
            if (checkOtherVillage.rows.length > 0) {
                return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลลูกบ้านนี้ในหมู่บ้านของคุณ' });
            }
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลเลขบัตรประชาชนนี้ในระบบจัดการประชากร' });
        }

        const row = result.rows[0];
        const hmJson = row.hm_json || {};

        const pRes = await client.query(`
            SELECT p.dob, p.gender,
                   (
                       SELECT cpm.image_url
                       FROM citizen_profiles_media cpm
                       WHERE cpm.profile_id = p.profile_id AND cpm.is_active = true
                       LIMIT 1
                   ) AS user_image
            FROM user_profiles p
            WHERE REGEXP_REPLACE(COALESCE(p.citizen_id::text, ''), '[^0-9]', '', 'g') = $1
            LIMIT 1
        `, [cleanCitizenId]).catch(() => ({ rows: [] }));

        const userImage = pRes.rows[0]?.user_image || null;
        const profileDob = pRes.rows[0]?.dob || null;
        const profileGender = pRes.rows[0]?.gender || null;

        res.json({
            success: true,
            data: {
                account_id: row.account_id,
                first_name: row.first_name,
                last_name: row.last_name,
                citizen_id: row.citizen_id,
                village_name: row.village_name,
                tambon_name_th: row.tambon_name_th,
                amphure_name_th: row.amphure_name_th,
                province_name_th: row.province_name_th,
                responsibilities: row.responsibilities,
                dob: profileDob || hmJson.dob || hmJson.birth_date || hmJson.date_of_birth || null,
                gender: profileGender || hmJson.gender || hmJson.sex || null,
                user_image: userImage || '/profile-img.jpg'
            }
        });
    } catch (error) {
        console.error("Search Citizen Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการค้นหาข้อมูล' });
    } finally {
        if (client) client.release();
    }
});



app.delete('/api/community-leaders/:id', async (req, res) => {
  const { id } = req.params;
  const recordId = parseInt(id, 10);

  if (isNaN(recordId)) {
    return res.status(400).json({ success: false, message: 'รหัสรายการไม่ถูกต้อง' });
  }

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');

    // ปลดการอ้างอิง parent_id ของรายการย่อยก่อนลบ เพื่อไม่ให้ติด foreign key
    await client.query(
      'UPDATE user_positions SET parent_id = NULL WHERE parent_id = $1',
      [recordId]
    );

    const result = await client.query(
      'DELETE FROM user_positions WHERE id = $1 RETURNING *',
      [recordId]
    );

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลตำแหน่งที่ต้องการลบ' });
    }

    await client.query('COMMIT');
    res.json({ success: true, message: 'ลบบุคลากรออกจากตำแหน่งสำเร็จ', data: result.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error deleting leader:', error);
    res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการลบข้อมูล: ' + error.message });
  } finally {
    client.release();
  }
});
// ==========================================
// API: ดึงข้อมูลผังผู้นำ (GET) - แก้คอลัมน์ position_name / profile_image แล้ว
// ==========================================
app.get('/api/community-leaders/:villageId', async (req, res) => {
    const { committee_id } = req.query;

    if (!committee_id) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุรหัสคณะทำงาน' });
    }

    const client = await pgPool.connect();
    try {
        const result = await client.query(`
            SELECT 
                upos.id,
                upos.parent_id,
                upos.committee_id,
                COALESCE(NULLIF(upos.custom_position_title, ''), sp.position_name, 'กรรมการชุมชน') AS role_name,
                upos.start_date,
                upos.end_date,
                upos.responsibilities,
                upos.account_id,
                COALESCE(p.first_name, hm.first_name) AS first_name,
                COALESCE(p.last_name, hm.last_name) AS last_name,
                COALESCE(
                    (
                        SELECT cpm.image_url
                        FROM citizen_profiles_media cpm
                        WHERE cpm.profile_id = p.profile_id AND cpm.is_active = true
                        LIMIT 1
                    ),
                    '/profile-img.jpg'
                ) AS user_image
            FROM user_positions upos
            LEFT JOIN sys_positions sp ON upos.position_id = sp.position_id
            LEFT JOIN user_accounts a ON upos.account_id::text = a.account_id::text
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            LEFT JOIN household_members hm ON upos.account_id::text = hm.member_id::text
            WHERE upos.committee_id::text = $1::text
        `, [String(committee_id)]);

        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Error fetching leaders:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูลผัง', error: error.message });
    } finally {
        if (client) client.release();
    }
});


// ==========================================
// API: ดึงข้อมูลผังผู้นำด้วย Committee ID (แบบปลอดภัย 100%)
// ==========================================
app.get('/api/community-leaders/by-committee/:committeeId', async (req, res) => {
    const { committeeId } = req.params;

    const client = await pgPool.connect();
    try {
        const result = await client.query(`
            SELECT 
                upos.id,
                upos.parent_id,
                upos.committee_id,
                COALESCE(NULLIF(upos.custom_position_title, ''), sp.position_name, 'กรรมการชุมชน') AS role_name,
                upos.start_date,
                upos.end_date,
                upos.responsibilities,
                upos.account_id,
                COALESCE(p.first_name, hm.first_name) AS first_name,
                COALESCE(p.last_name, hm.last_name) AS last_name,
                COALESCE(
                    (
                        SELECT cpm.image_url
                        FROM citizen_profiles_media cpm
                        WHERE cpm.profile_id = p.profile_id AND cpm.is_active = true
                        LIMIT 1
                    ),
                    '/profile-img.jpg'
                ) AS user_image
            FROM user_positions upos
            LEFT JOIN sys_positions sp ON upos.position_id = sp.position_id 
            LEFT JOIN user_accounts a ON upos.account_id::text = a.account_id::text
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            LEFT JOIN household_members hm ON upos.account_id::text = hm.member_id::text
            WHERE upos.committee_id::integer = $1::integer
        `, [committeeId]);

        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Error fetching leaders by committee:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดจากฐานข้อมูล', error: error.message });
    } finally {
        if (client) client.release();
    }
});
// ==========================================
// API: ดึงข้อมูลผังผู้นำ (V2) - ดึงรูปโปรไฟล์จริงจาก citizen_profiles_media
// ==========================================
app.get('/api/v2/committee-leaders/:committeeId', async (req, res) => {
    const { committeeId } = req.params;

    const client = await pgPool.connect();
    try {
        const result = await client.query(`
            SELECT 
                upos.id,
                upos.parent_id,
                upos.committee_id,
                COALESCE(NULLIF(upos.custom_position_title, ''), sp.position_name, 'กรรมการชุมชน') AS role_name,
                upos.start_date,
                upos.end_date,
                upos.responsibilities,
                upos.account_id,
                COALESCE(p.first_name, hm.first_name) AS first_name,
                COALESCE(p.last_name, hm.last_name) AS last_name,
                hm.citizen_id,
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = a.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS direct_image
            FROM user_positions upos
            LEFT JOIN sys_positions sp ON upos.position_id = sp.position_id 
            LEFT JOIN user_accounts a ON upos.account_id::text = a.account_id::text
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            LEFT JOIN household_members hm ON upos.account_id::text = hm.member_id::text
            WHERE upos.committee_id::integer = $1::integer
        `, [committeeId]);

        const rowsWithImages = await Promise.all(result.rows.map(async (row) => {
            let finalImage = row.direct_image || null;

            if (!finalImage && row.citizen_id) {
                const cleanId = String(row.citizen_id).replace(/\D/g, '');
                if (cleanId.length >= 6) {
                    const imgRes = await client.query(`
                        SELECT cpm.image_url
                        FROM user_profiles p
                        JOIN citizen_profiles_media cpm ON cpm.profile_id = p.profile_id AND cpm.is_active = true
                        WHERE REGEXP_REPLACE(COALESCE(p.citizen_id::text, ''), '[^0-9]', '', 'g') = $1
                        LIMIT 1
                    `, [cleanId]).catch(() => ({ rows: [] }));
                    if (imgRes.rows.length > 0 && imgRes.rows[0].image_url) {
                        finalImage = imgRes.rows[0].image_url;
                    }
                }
            }

            return {
                ...row,
                user_image: finalImage || '/profile-img.jpg'
            };
        }));

        res.json({ success: true, data: rowsWithImages });
    } catch (error) {
        console.error("Error fetching v2 leaders:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูล', error: error.message });
    } finally {
        if (client) client.release();
    }
});

// ==========================================
// API: เพิ่มคณะทำงาน / โครงการใหม่
// ==========================================
app.post('/api/community-committees', async (req, res) => {
    const { village_id, committee_name, description } = req.body;
    let client;
    try {
        client = await pgPool.connect();
        await client.query(
            'INSERT INTO community_committees (village_id, committee_name, description) VALUES ($1, $2, $3)', 
            [village_id, committee_name, description]
        );
        res.json({ success: true, message: 'สร้างคณะทำงานใหม่สำเร็จ' });
    } catch (error) {
        console.error('Error in POST /api/community-committees:', error); // เพิ่มเพื่อดู error log ใน server
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการสร้างคณะทำงาน: ' + error.message }); // ส่ง error กลับไปที่ frontend ให้เห็นชัดเจน
    } finally {
        if (client) {
            client.release(); // คืน connection ให้ pool เสมอ
        }
    }
});

// ==========================================
// API: อัปเดต/แก้ไข ข้อมูลผู้นำ (อัปเกรดให้เปลี่ยนชื่อตำแหน่งได้)
// ==========================================
app.put('/api/community-leaders/:recordId', async (req, res) => {
    const { recordId } = req.params;
    
    // 🌟 เพิ่มการรับ position_name เข้ามาด้วย
    const { position_name, account_id, start_date, end_date, responsibilities } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 🌟 1. ดักจับและแปลงชื่อตำแหน่งให้เป็น position_id ก่อน (เหมือนตอนเพิ่มข้อมูล)
        let currentPositionId = null;
        if (position_name) {
            const posResult = await client.query('SELECT position_id FROM sys_positions WHERE position_name = $1 LIMIT 1', [position_name]);
            if (posResult.rows.length > 0) {
                currentPositionId = posResult.rows[0].position_id;
            } else {
                const maxIdResult = await client.query('SELECT COALESCE(MAX(position_id), 0) + 1 as next_id FROM sys_positions WHERE position_id < 999');
                currentPositionId = maxIdResult.rows[0].next_id;
                await client.query(`INSERT INTO sys_positions (position_id, position_name, position_level) VALUES ($1, $2, 'VILLAGE')`, [currentPositionId, position_name]);
            }
        }

        // 🌟 2. อัปเดตข้อมูลทั้งหมด รวมถึง position_id ด้วย
        const updateQuery = `
            UPDATE user_positions 
            SET account_id = $1, 
                start_date = $2, 
                end_date = $3, 
                responsibilities = $4,
                position_id = COALESCE($5, position_id) 
            WHERE id = $6
        `;
        
        await client.query(updateQuery, [
            account_id, 
            start_date, 
            end_date || null, 
            responsibilities, 
            currentPositionId, 
            recordId
        ]);

        await client.query('COMMIT');
        res.json({ success: true, message: 'อัปเดตข้อมูลสำเร็จ' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Update Leader Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการอัปเดต' });
    } finally {
        if (client) client.release();
    }
});


// ==========================================
// API: ลบข้อมูลผู้นำออกจากตำแหน่ง (Set is_active = false)
// ==========================================
app.delete('/api/community-leaders/:recordId', async (req, res) => {
    const { recordId } = req.params;
    
    const client = await pgPool.connect();
    try {
        await client.query(`
            UPDATE user_positions 
            SET is_active = false 
            WHERE id = $1
        `, [recordId]);
        
        res.json({ success: true, message: 'ลบข้อมูลบุคลากรออกจากตำแหน่งสำเร็จ' });
    } catch (error) {
        console.error("Delete Leader Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการลบข้อมูล' });
    } finally {
        client.release();
    }
});

// ==========================================
// API: ดึงรายชื่อแท็บคณะทำงาน (GET)
// ==========================================
app.get('/api/community-committees/:villageId', async (req, res) => {
    const { villageId } = req.params;
    const client = await pgPool.connect();
    
    try {
        // 🌟 ดึงข้อมูลโดยแปลง village_id ให้เป็น text เพื่อป้องกัน error
        const result = await client.query(
            'SELECT * FROM community_committees WHERE village_id::text = $1::text ORDER BY committee_name ASC', 
            [villageId]
        );
        
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Error fetching committees:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูลคณะทำงาน' });
    } finally {
        if (client) client.release(); // คืน Connection เสมอ
    }
});
// ==========================================
// API: เพิ่มบุคลากรลงในผังคณะทำงาน (แก้ปัญหา $9 integer)
// ==========================================
app.post('/api/community-leaders', async (req, res) => {
    const { village_id, committee_id, position_name, account_id, start_date, end_date, responsibilities, parent_id } = req.body;

    // 🌟 1. ดักจับและแปลง parent_id ให้เป็นตัวเลข (Integer) หรือ null เท่านั้น ป้องกัน Error $9
    let safeParentId = parseInt(parent_id, 10);
    if (isNaN(safeParentId)) {
        safeParentId = null;
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN'); 

        let currentPositionId = null;
        const posResult = await client.query('SELECT position_id FROM sys_positions WHERE position_name = $1 LIMIT 1', [position_name]);
        if (posResult.rows.length > 0) currentPositionId = posResult.rows[0].position_id;
        else {
            const maxIdResult = await client.query('SELECT COALESCE(MAX(position_id), 0) + 1 as next_id FROM sys_positions WHERE position_id < 999');
            currentPositionId = maxIdResult.rows[0].next_id;
            await client.query(`INSERT INTO sys_positions (position_id, position_name, position_level) VALUES ($1, $2, 'VILLAGE')`, [currentPositionId, position_name]);
        }

        const insertQuery = `
            INSERT INTO user_positions (
                account_id, position_id, scope_type, scope_id, start_date, end_date, responsibilities, is_active, committee_id, parent_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9) RETURNING id
        `;
        
        await client.query(insertQuery, [
            account_id, 
            currentPositionId, 
            'VILLAGE', 
            village_id, 
            start_date, 
            end_date || null, 
            responsibilities, 
            committee_id, 
            safeParentId // 🌟 2. ใช้ safeParentId ที่ผ่านการกรองแล้ว ส่งเข้า $9
        ]);

        await client.query('COMMIT'); 
        res.json({ success: true, message: 'เพิ่มข้อมูลสำเร็จ' });
    } catch (error) {
        await client.query('ROLLBACK'); 
        console.error("Add Leader Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการเพิ่มข้อมูล' });
    } finally {
        client.release();
    }
});

// ==========================================
// API: ค้นหาข้อมูลลูกบ้านด้วยเลขบัตรประชาชน
// ==========================================
app.get('/api/search-citizen/:citizenId', async (req, res) => {
    const { citizenId } = req.params;
    console.log("กำลังค้นหาเลขบัตรประชาชน:", JSON.stringify(citizenId)); // เพิ่มบรรทัดนี้เพื่อเช็คค่าที่รับมา
    
    const client = await pgPool.connect();
    
    try {
        const result = await client.query(`
            SELECT 
                profile_id as account_id, 
                first_name, 
                last_name
            FROM user_profiles 
            WHERE TRIM(citizen_id) = TRIM($1)
        `, [citizenId]); // ใช้ TRIM() ตัดช่องว่างหัวท้ายเพื่อป้องกันปัญหาข้อมูลไม่ตรงกัน

        if (result.rows.length > 0) {
            res.json({ success: true, data: result.rows[0] });
        } else {
            res.json({ success: false, message: 'ไม่พบข้อมูลลูกบ้านจากเลขบัตรนี้' });
        }
    } catch (error) {
        console.error("Search Citizen Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการค้นหา' });
    } finally {
        client.release();
    }
});


// 🌟 API ดึงข้อมูลกลุ่มเมนู (เพิ่มใหม่)
app.get('/api/menu-groups', async (req, res) => {
    const client = await pgPool.connect();
    try {
        const result = await client.query(`
            SELECT group_id, group_name 
            FROM sys_menu_groups 
            ORDER BY display_order ASC
        `);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Fetch Menu Groups Error:", error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงกลุ่มเมนู' });
    } finally {
        client.release();
    }
});


// ดึงรายการคณะทำงานของหมู่บ้านนั้นๆ
app.get('/api/committees', async (req, res) => {
    // สมมติว่าดึง village_id จาก token ที่แนบมา หรือจาก req.query
    const { village_id } = req.query; 

    try {
        const query = `
            SELECT * FROM community_committees 
            WHERE village_id = $1 
            ORDER BY created_at ASC
        `;
        const result = await pgPool.query(query, [village_id]);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});
// ==========================================
// API: ดึงรายชื่อคณะทำงาน/โครงการ ของหมู่บ้าน
// ==========================================
app.get('/api/community-committees/:villageId', async (req, res) => {
    // 🌟 ดักและแปลง villageId ให้เป็นตัวเลข (Integer) ก่อนเสมอ
    const villageId = parseInt(req.params.villageId, 10);
    
    // ถ้าแปลงแล้วไม่ใช่ตัวเลข ให้ตีกลับไปเลย ป้องกัน DB Error
    if (isNaN(villageId)) {
        return res.status(400).json({ success: false, message: 'รหัสหมู่บ้านไม่ถูกต้อง (ต้องเป็นตัวเลข)' });
    }

    const client = await pgPool.connect();
    try {
        const result = await client.query('SELECT * FROM community_committees WHERE village_id = $1 ORDER BY committee_id ASC', [villageId]);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("🔥 DB Error (Get Committees):", error);
        res.status(500).json({ success: false, message: 'DB Error: ' + error.message });
    } finally {
        if (client) client.release();
    }
});


// ==========================================
// 🌟 API สำหรับลบคณะทำงาน (DELETE)
// ==========================================
app.delete('/api/community-committees/:id', async (req, res) => {
    const { id } = req.params;
    const client = await pgPool.connect();

    try {
        await client.query('BEGIN');

        // 1. ลบความสัมพันธ์ตำแหน่งบุคลากรที่ผูกกับ committee_id นี้ก่อน (ป้องกันติด Foreign Key)
        await client.query('DELETE FROM user_positions WHERE committee_id = $1', [id]);

        // 2. ลบตัวคณะทำงานออกจากตาราง
        const result = await client.query(
            'DELETE FROM community_committees WHERE committee_id = $1 RETURNING *;',
            [id]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลคณะทำงานที่ต้องการลบ' });
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'ลบคณะทำงานสำเร็จ' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error deleting committee:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});


// ==========================================
// 🌟 API แต่งตั้งตำแหน่ง (ปลดคนเก่าเป็นอดีตอัตโนมัติ + อัปเดตผู้ใหญ่บ้านในตาราง villages)
// ==========================================
app.post('/api/assign-role', async (req, res) => {
    const {
        target_account_id,
        position_id,
        scope_type,
        scope_id,
        approval_pin,
        start_date,
        end_date
    } = req.body;

    if (!target_account_id || !position_id || !scope_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    if (approval_pin !== undefined && approval_pin !== '123456') {
        return res.status(401).json({ success: false, message: 'รหัสอนุมัติไม่ถูกต้อง' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. เคลียร์ตำแหน่งที่หมดวาระอัตโนมัติก่อน
        await syncExpiredPositions(client);

        const finalScopeType = scope_type || 'VILLAGE';
        const sDate = start_date || new Date().toISOString().split('T')[0];
        const eDate = end_date || null;

        // 2. ถ้าหมู่บ้านนี้มีคนครองตำแหน่งเดิมที่ยัง Active อยู่ -> ปรับเป็น FORMER อัตโนมัติ
        await client.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'FORMER',
                end_date = CURRENT_DATE,
                end_reason = 'พ้นจากตำแหน่งเนื่องจากมีการแต่งตั้งคนใหม่แทน'
            WHERE position_id = $1
              AND (scope_id::text = $2::text OR village_id::text = $2::text)
              AND is_active = true
        `, [position_id, String(scope_id)]);

        // 3. บันทึกคนใหม่เป็นผู้ดำรงตำแหน่งปัจจุบัน
        const insertRes = await client.query(`
            INSERT INTO user_positions (account_id, position_id, scope_type, scope_id, start_date, end_date, is_active, status)
            VALUES ($1, $2, $3, $4, $5, $6, true, 'ACTIVE')
            RETURNING *
        `, [target_account_id, position_id, finalScopeType, scope_id, sDate, eDate]);

        // 4. อัปเดตผู้ใหญ่บ้านปัจจุบันในตาราง villages
        if (finalScopeType === 'VILLAGE') {
            await client.query(
                'UPDATE villages SET headman_account_id = $1 WHERE village_id::text = $2::text',
                [target_account_id, String(scope_id)]
            );
        }

        await client.query('COMMIT');
        res.json({
            success: true,
            message: 'แต่งตั้งตำแหน่งสำเร็จ (คนเก่าถูกปรับเป็นอดีตอัตโนมัติ)',
            assigned_date: new Date().toISOString(),
            data: insertRes.rows[0]
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error assigning role:', error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการแต่งตั้งตำแหน่ง: ' + error.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 🌟 API ดึงรายการหมู่บ้านทั้งหมดสำหรับให้เลือกตอนแต่งตั้ง
// ==========================================
app.get('/api/villages-list', async (req, res) => {
    try {
        // ดึงข้อมูลหมู่บ้านทั้งหมด (ในระบบจริงอาจจะกรองตามตำบล/อำเภอของนายอำเภอที่กำลังล็อกอิน)
        const query = `
            SELECT village_id, village_no, village_name 
            FROM villages 
            ORDER BY village_no ASC;
        `;
        const result = await pgPool.query(query);
        
        // จัด Format ข้อมูลส่งกลับไปให้ Frontend
        const formattedVillages = result.rows.map(v => ({
            village_id: v.village_id,
            name: `${v.village_no} ${v.village_name}`
        }));

        res.json({ success: true, data: formattedVillages });
    } catch (error) {
        console.error('Error fetching villages list:', error);
        res.status(500).json({ success: false, message: 'ไม่สามารถดึงข้อมูลหมู่บ้านได้' });
    }
});

// ==========================================
// API ค้นหาข้อมูลประชาชนแบบละเอียด (ดึงรูป Profile + ต.อ.จ. + วันเริ่ม/หมดวาระเดิม)
// ==========================================
app.get('/api/search-citizen-full/:citizenId', async (req, res) => {
    const { citizenId } = req.params;
    try {
        const result = await pgPool.query(`
            SELECT 
                ua.account_id AS real_account_id,
                ua.account_id,
                ua.village_id,
                ua.area_code,
                up.profile_id,
                up.citizen_id,
                up.first_name,
                up.last_name,
                up.nickname,
                up.gender,
                up.dob,
                up.house_no,
                -- ✨ ดึงรูป Profile ล่าสุดที่เปิดใช้งานจากตาราง citizen_profiles_media
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = up.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS user_image,
                -- ✨ ดึงหมู่บ้าน + ตำบล + อำเภอ + จังหวัด
                v.village_no,
                v.village_name,
                t.tambon_name_th AS tambon_name,
                t.zip_code,
                a.amphure_name_th AS amphure_name,
                p.province_name_th AS province_name,
                -- ✨ ดึงตำแหน่งเดิม + วันเริ่มดำรงตำแหน่ง + วันหมดวาระ (ล่าสุด)
                COALESCE(latest_pos.position_name, 'ประชาชนทั่วไป') AS prev_position,
                latest_pos.start_date AS current_start_date,
                latest_pos.end_date AS current_end_date
            FROM user_profiles up
            JOIN user_accounts ua ON up.profile_id = ua.profile_id
            LEFT JOIN villages v ON ua.village_id = v.village_id
            -- ✨ เชื่อมตำบลแบบรองรับทั้ง tambon_id, tambon_code และ area_code
            LEFT JOIN sys_tambons t ON (
                CAST(v.tambon_id AS TEXT) = CAST(t.tambon_id AS TEXT)
                OR CAST(v.tambon_id AS TEXT) = CAST(t.tambon_code AS TEXT)
                OR CAST(ua.area_code AS TEXT) = CAST(t.tambon_code AS TEXT)
            )
            LEFT JOIN sys_amphures a ON (
                CAST(t.amphure_id AS TEXT) = CAST(a.amphure_id AS TEXT)
                OR CAST(t.amphure_id AS TEXT) = CAST(a.amphure_code AS TEXT)
            )
            LEFT JOIN sys_provinces p ON (
                CAST(a.province_id AS TEXT) = CAST(p.province_id AS TEXT)
                OR CAST(a.province_id AS TEXT) = CAST(p.province_code AS TEXT)
            )
            LEFT JOIN LATERAL (
                SELECT sp.position_name, upos.start_date, upos.end_date
                FROM user_positions upos
                JOIN sys_positions sp ON upos.position_id = sp.position_id
                WHERE upos.account_id = ua.account_id
                ORDER BY upos.start_date DESC NULLS LAST
                LIMIT 1
            ) latest_pos ON true
            WHERE up.citizen_id = $1
            LIMIT 1
        `, [citizenId.trim()]);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลประชาชนจากเลขบัตรนี้' });
        }

        const row = result.rows[0];
        const thMonths = ['มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน','กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'];

        // แปลงวันที่เป็นภาษาไทย
        const toThaiDate = (dateVal) => {
            if (!dateVal) return 'ไม่ระบุ';
            const d = new Date(dateVal);
            if (isNaN(d.getTime())) return 'ไม่ระบุ';
            return `${d.getDate()} ${thMonths[d.getMonth()]} ${d.getFullYear() + 543}`;
        };

        // แปลงเพศ
        const genderMap = { MALE: 'ชาย', FEMALE: 'หญิง', OTHER: 'อื่นๆ' };
        const genderText = genderMap[(row.gender || '').toUpperCase()] || row.gender || 'ไม่ระบุ';

        // คำนวณอายุ
        let age = '-';
        if (row.dob) {
            const dobDate = new Date(row.dob);
            const today = new Date();
            age = today.getFullYear() - dobDate.getFullYear();
            const m = today.getMonth() - dobDate.getMonth();
            if (m < 0 || (m === 0 && today.getDate() < dobDate.getDate())) age--;
        }

        // ประกอบที่อยู่เต็ม
        const addressParts = [
            row.house_no ? `บ้านเลขที่ ${row.house_no}` : null,
            row.village_no ? `หมู่ ${row.village_no}` : null,
            row.village_name ? `${row.village_name}` : null,
            row.tambon_name ? `ต.${row.tambon_name}` : null,
            row.amphure_name ? `อ.${row.amphure_name}` : null,
            row.province_name ? `จ.${row.province_name}` : null,
            row.zip_code ? `${row.zip_code}` : null
        ].filter(Boolean);

        res.json({
            success: true,
            data: {
                ...row,
                gender: genderText,
                age,
                birth_date: toThaiDate(row.dob),
                address: addressParts.length > 0 ? addressParts.join(' ') : 'ยังไม่ระบุที่อยู่',
                current_start_date_thai: toThaiDate(row.current_start_date),
                current_end_date_thai: toThaiDate(row.current_end_date)
            }
        });
    } catch (err) {
        console.error('Search Citizen Full Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// ==========================================
// 1. ฟังก์ชันปรับหมดวาระอัตโนมัติ (ทำงานทุกครั้งที่มีการค้นหา / แต่งตั้ง / Login)
// ==========================================
async function syncExpiredPositions(dbClient = pgPool) {
    try {
        await dbClient.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'EXPIRED',
                end_reason = 'หมดวาระอัตโนมัติตามกำหนด'
            WHERE is_active = true
              AND end_date IS NOT NULL
              AND end_date < CURRENT_DATE
        `);
    } catch (err) {
        console.error('Sync Expired Positions Error:', err.message);
    }
}
// ==========================================
// 2. API ปรับพ้นจากตำแหน่งด้วยมือ (เปลี่ยนจาก ผู้ใหญ่บ้าน -> อดีตผู้ใหญ่บ้าน ระดับประชาชน)
// ==========================================
app.post('/api/demote-position', async (req, res) => {
    const { target_account_id, approval_pin, reason } = req.body;
    if (!target_account_id || !approval_pin) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. ปรับสถานะตำแหน่งที่ยัง Active อยู่ให้กลายเป็นอดีต (is_active = false)
        const result = await client.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'FORMER',
                end_date = CURRENT_DATE,
                end_reason = $1
            WHERE account_id = $2 AND is_active = true
            RETURNING *
        `, [reason || 'พ้นจากตำแหน่ง (ปรับระดับเป็นประชาชน)', target_account_id]);

        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบตำแหน่งที่ยังดำรงอยู่ของบุคคลนี้' });
        }

        // 2. รีเซ็ต role ในตาราง user_accounts กลับเป็นประชาชน (CITIZEN)
        await client.query(
            `UPDATE user_accounts SET role = 'CITIZEN' WHERE account_id = $1`,
            [target_account_id]
        );

        // 3. ล้างชื่อผู้ใหญ่บ้านคนเก่าออกจากตาราง villages เพื่อให้ตำแหน่งว่างรอคนใหม่
        await client.query(
            `UPDATE villages SET headman_account_id = NULL WHERE headman_account_id = $1`,
            [target_account_id]
        );

        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'ปรับสถานะเป็น "อดีตผู้ใหญ่บ้าน (ระดับประชาชน)" เรียบร้อยแล้ว สามารถแต่งตั้งคนใหม่แทนได้ทันที',
            data: result.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Demote Position Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 3. อัปเดต API แต่งตั้งตำแหน่ง (/api/assign-role)
//    - ปลดคนเก่าของหมู่บ้านเดียวกันเป็น "อดีตผู้ใหญ่บ้าน" อัตโนมัติ
//    - แต่งตั้งคนใหม่เป็น "ผู้ใหญ่บ้าน" (is_active = true) เพื่อให้ Login ทำงานต่อได้ทันที
// ==========================================
app.post('/api/assign-role', async (req, res) => {
    const { target_account_id, position_id, scope_type, scope_id, start_date, end_date, approval_pin } = req.body;
    if (!target_account_id || !position_id || !scope_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 3.1 เคลียร์ตำแหน่งที่หมดวาระอัตโนมัติก่อน
        await syncExpiredPositions(client);

        // 3.2 ถ้าหมู่บ้านนี้ (scope_id) มีผู้ใหญ่บ้านคนเก่าที่ยัง Active อยู่ -> ปรับเป็น "อดีตผู้ใหญ่บ้าน" อัตโนมัติ
        await client.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'FORMER',
                end_date = CURRENT_DATE,
                end_reason = 'พ้นจากตำแหน่งเนื่องจากมีการแต่งตั้งคนใหม่แทน'
            WHERE position_id = $1
              AND scope_id = $2
              AND is_active = true
        `, [position_id, scope_id]);

        // 3.3 บันทึกคนใหม่เป็นผู้ใหญ่บ้านปัจจุบัน (is_active = true)
        const insertRes = await client.query(`
            INSERT INTO user_positions (account_id, position_id, scope_type, scope_id, start_date, end_date, is_active, status)
            VALUES ($1, $2, $3, $4, $5, $6, true, 'ACTIVE')
            RETURNING *
        `, [target_account_id, position_id, scope_type || 'VILLAGE', scope_id, start_date, end_date]);

        await client.query('COMMIT');
        res.json({
            success: true,
            message: 'แต่งตั้งผู้ใหญ่บ้านคนใหม่สำเร็จ (คนเก่าถูกปรับเป็นอดีตผู้ใหญ่บ้านอัตโนมัติ)',
            data: insertRes.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Assign Role Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});// ==========================================
// 1. ฟังก์ชันปรับหมดวาระอัตโนมัติ (ทำงานทุกครั้งที่มีการค้นหา / แต่งตั้ง / Login)
// ==========================================
async function syncExpiredPositions(dbClient = pgPool) {
    try {
        await dbClient.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'EXPIRED',
                end_reason = 'หมดวาระอัตโนมัติตามกำหนด'
            WHERE is_active = true
              AND end_date IS NOT NULL
              AND end_date < CURRENT_DATE
        `);
    } catch (err) {
        console.error('Sync Expired Positions Error:', err.message);
    }
}

// ==========================================
// 2. API ปรับพ้นจากตำแหน่งด้วยมือ (เปลี่ยนจาก ผู้ใหญ่บ้าน -> อดีตผู้ใหญ่บ้าน ระดับประชาชน)
// ==========================================
app.post('/api/demote-position', async (req, res) => {
    const { target_account_id, approval_pin, reason } = req.body;
    if (!target_account_id || !approval_pin) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. ปรับสถานะตำแหน่งที่ยัง Active อยู่ให้กลายเป็นอดีต (is_active = false)
        const result = await client.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'FORMER',
                end_date = CURRENT_DATE,
                end_reason = $1
            WHERE account_id = $2 AND is_active = true
            RETURNING *
        `, [reason || 'พ้นจากตำแหน่ง (ปรับระดับเป็นประชาชน)', target_account_id]);

        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบตำแหน่งที่ยังดำรงอยู่ของบุคคลนี้' });
        }

        // 2. รีเซ็ต role ในตาราง user_accounts กลับเป็นประชาชน (CITIZEN)
        await client.query(
            `UPDATE user_accounts SET role = 'CITIZEN' WHERE account_id = $1`,
            [target_account_id]
        );

        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'ปรับสถานะเป็น "อดีตผู้ใหญ่บ้าน (ระดับประชาชน)" เรียบร้อยแล้ว สามารถแต่งตั้งคนใหม่แทนได้ทันที',
            data: result.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Demote Position Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 3. อัปเดต API แต่งตั้งตำแหน่ง (/api/assign-role)
//    - ปลดคนเก่าของหมู่บ้านเดียวกันเป็น "อดีตผู้ใหญ่บ้าน" อัตโนมัติ
//    - แต่งตั้งคนใหม่เป็น "ผู้ใหญ่บ้าน" (is_active = true) เพื่อให้ Login ทำงานต่อได้ทันที
// ==========================================
app.post('/api/assign-role', async (req, res) => {
    const { target_account_id, position_id, scope_type, scope_id, start_date, end_date, approval_pin } = req.body;
    if (!target_account_id || !position_id || !scope_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 3.1 เคลียร์ตำแหน่งที่หมดวาระอัตโนมัติก่อน
        await syncExpiredPositions(client);

        // 3.2 ถ้าหมู่บ้านนี้ (scope_id) มีผู้ใหญ่บ้านคนเก่าที่ยัง Active อยู่ -> ปรับเป็น "อดีตผู้ใหญ่บ้าน" อัตโนมัติ
        await client.query(`
            UPDATE user_positions
            SET is_active = false,
                status = 'FORMER',
                end_date = CURRENT_DATE,
                end_reason = 'พ้นจากตำแหน่งเนื่องจากมีการแต่งตั้งคนใหม่แทน'
            WHERE position_id = $1
              AND scope_id = $2
              AND is_active = true
        `, [position_id, scope_id]);

        // 3.3 บันทึกคนใหม่เป็นผู้ใหญ่บ้านปัจจุบัน (is_active = true)
        const insertRes = await client.query(`
            INSERT INTO user_positions (account_id, position_id, scope_type, scope_id, start_date, end_date, is_active, status)
            VALUES ($1, $2, $3, $4, $5, $6, true, 'ACTIVE')
            RETURNING *
        `, [target_account_id, position_id, scope_type || 'VILLAGE', scope_id, start_date, end_date]);

        await client.query('COMMIT');
        res.json({
            success: true,
            message: 'แต่งตั้งผู้ใหญ่บ้านคนใหม่สำเร็จ (คนเก่าถูกปรับเป็นอดีตผู้ใหญ่บ้านอัตโนมัติ)',
            data: insertRes.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Assign Role Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// ==========================================
// API: เพิ่มข้อมูลบ้าน
// ==========================================
app.post('/api/households', async (req, res) => {
    try {
        const { village_id, house_no, expected_member_count } = req.body;
        
        // 🌟 แก้ไขตรง INSERT นี้ให้รับ expected_member_count ด้วย
        const result = await pgPool.query(`
            INSERT INTO households (village_id, house_no, expected_member_count)
            VALUES ($1, $2, $3)
            RETURNING *
        `, [village_id, house_no, expected_member_count || 0]);
        
        res.json({ success: true, message: 'สร้างข้อมูลบ้านสำเร็จ', data: result.rows[0] });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 2. API ดึงรายชื่อบ้านทั้งหมดในเขตรับผิดชอบ (สำหรับหน้าแดชบอร์ดของผู้ใหญ่บ้าน)
app.get('/api/households/village/:villageId', async (req, res) => {
    const { villageId } = req.params;
    
    try {
        // ดึงบ้านเลขที่ พิกัด สถานะ และนับจำนวนคนในบ้านนั้นๆ
        const query = `
            SELECT h.household_id, h.house_no, h.occupancy_status, h.latitude, h.longitude,
                   COUNT(hm.member_id) AS total_members
            FROM households h
            LEFT JOIN household_members hm ON h.household_id = hm.household_id
            WHERE h.village_id = $1
            GROUP BY h.household_id
            ORDER BY h.house_no ASC;
        `;
        const result = await pgPool.query(query, [villageId]);
        
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('Error fetching households:', error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูลบ้าน' });
    }
});

// ==========================================
// 🌟 API สำหรับระบบ "ค้นหา -> บันทึกบ้าน -> เพิ่มประชากรต่อเนื่อง"
// ==========================================

// 1. ดึงความคืบหน้า (Progress) เทียบกับเป้าหมายจากภาครัฐ
app.get('/api/villages/:villageId/progress', async (req, res) => {
    const { villageId } = req.params;
    try {
        const query = `
            SELECT
                v.household_count AS target_houses,
                v.population_count AS target_population,
                (SELECT COUNT(*) FROM households WHERE village_id = $1) AS actual_houses,
                (SELECT COUNT(*) FROM household_members hm JOIN households h ON hm.household_id = h.household_id WHERE h.village_id = $1) AS actual_population
            FROM villages v WHERE v.village_id = $1;
        `;
        const result = await pgPool.query(query, [villageId]);
        if (result.rows.length > 0) res.json({ success: true, data: result.rows[0] });
        else res.json({ success: false, message: 'ไม่พบข้อมูลหมู่บ้าน' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Server Error' });
    }
});

// 2. ค้นหาบ้านเลขที่ในหมู่บ้าน (เช็คว่ามีบันทึกหรือยัง)
app.get('/api/households/search', async (req, res) => {
    const { village_id, house_no } = req.query;
    try {
        const query = `SELECT * FROM households WHERE village_id = $1 AND house_no = $2 LIMIT 1`;
        const result = await pgPool.query(query, [village_id, house_no]);
        if (result.rows.length > 0) res.json({ success: true, data: result.rows[0] });
        else res.json({ success: true, data: null }); // ยังไม่มีบ้านนี้
    } catch (error) {
        res.status(500).json({ success: false, message: 'Server Error' });
    }
});

// 3. ดึงรายชื่อคนในบ้าน (กรณีค้นหาเจอบ้านแล้ว จะได้โชว์ว่ามีใครอยู่บ้าง)
app.get('/api/households/:householdId/members', async (req, res) => {
    const { householdId } = req.params;
    try {
        const query = `SELECT * FROM household_members WHERE household_id = $1 ORDER BY created_at ASC`;
        const result = await pgPool.query(query, [householdId]);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Server Error' });
    }
});

// 4. บันทึกบ้านอย่างเดียว (แยกปุ่มบันทึก)
app.post('/api/households/single', async (req, res) => {
    const { village_id, house_no, latitude, longitude, occupancy_status, created_by } = req.body;
    try {
        const query = `
            INSERT INTO households (village_id, house_no, latitude, longitude, occupancy_status, created_by)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING *;
        `;
        const result = await pgPool.query(query, [village_id, house_no, latitude, longitude, occupancy_status, created_by]);
        res.json({ success: true, data: result.rows[0], message: 'บันทึกบ้านสำเร็จ' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'บันทึกบ้านล้มเหลว อาจมีข้อมูลซ้ำ' });
    }
});

// 5. บันทึกประชากรเข้าบ้าน 1 คน (กดเพิ่มทีละคนต่อเนื่อง)
app.post('/api/households/:householdId/members', async (req, res) => {
    const { householdId } = req.params;
    const member = req.body;
    try {
        const cleanCitizenId = member.is_foreigner ? member.citizen_id : (member.citizen_id || '').replace(/-/g, '');
        const query = `
            INSERT INTO household_members (
                household_id, citizen_id, first_name, last_name, nickname, date_of_birth, gender,
                is_head_of_household, resident_type, living_status, nationality, origin_location
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *;
        `;
        const result = await pgPool.query(query, [
            householdId, cleanCitizenId || null, member.first_name, member.last_name, member.nickname || null,
            member.date_of_birth || null, member.gender || null, member.is_head_of_household || false,
            member.resident_type || 'REGISTERED', member.living_status || 'LIVING_HERE',
            member.nationality || 'THAI', member.origin_location || null
        ]);
        res.json({ success: true, data: result.rows[0], message: 'เพิ่มประชากรสำเร็จ' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'บันทึกประชากรล้มเหลว' });
    }
});

// 6. อัปเดตสถานะลูกบ้าน (ย้ายออก / เสียชีวิต)
app.put('/api/members/:memberId/status', async (req, res) => {
    const { memberId } = req.params;
    const { living_status } = req.body; // 'MOVED_AWAY' หรือ 'DECEASED'
    try {
        const query = `UPDATE household_members SET living_status = $1 WHERE member_id = $2 RETURNING *`;
        const result = await pgPool.query(query, [living_status, memberId]);
        res.json({ success: true, data: result.rows[0], message: 'อัปเดตสถานะสำเร็จ' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'อัปเดตสถานะล้มเหลว' });
    }
});

// 7. ดึงรายการทะเบียนบ้านทั้งหมด (จำกัด 10 รายการล่าสุด) สำหรับ Card ข้อมูล
app.get('/api/villages/:villageId/households', async (req, res) => {
    const { villageId } = req.params;
    try {
        const query = `
            SELECT h.household_id, h.house_no, h.occupancy_status,
                   (SELECT COUNT(*) FROM household_members WHERE household_id = h.household_id) as total_members
            FROM households h
            WHERE h.village_id = $1
            ORDER BY h.created_at DESC
            LIMIT 10;
        `;
        const result = await pgPool.query(query, [villageId]);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, message: 'ดึงข้อมูลทะเบียนบ้านล้มเหลว' });
    }
});

// 8. บันทึก/อัปเดตข้อมูลเป้าหมาย (บ้านและประชากร) ของหมู่บ้าน
app.put('/api/villages/:villageId/targets', async (req, res) => {
    const { villageId } = req.params;
    const { target_houses, target_population } = req.body;
    try {
        const query = `
            UPDATE villages 
            SET household_count = $1, population_count = $2 
            WHERE village_id = $3 
            RETURNING *;
        `;
        const result = await pgPool.query(query, [target_houses, target_population, villageId]);
        res.json({ success: true, data: result.rows[0], message: 'อัปเดตเป้าหมายสำเร็จ' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'อัปเดตเป้าหมายล้มเหลว' });
    }
});
// ==========================================
// 🌟 API สำหรับลงทะเบียนผู้ใหญ่บ้าน (1 หมู่บ้าน ลงทะเบียนได้ 1 ครั้งเท่านั้น)
// ==========================================
app.post('/api/villages/register', async (req, res) => {
    const {
        village_id,
        latitude, longitude,
        citizen_id, first_name, last_name, nickname, phone_number, password,
        gender, dob,
        referrer_account_id
    } = req.body;

    if (!phone_number || !password || !village_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน กรุณาเลือกหมู่บ้าน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 🔒 0. ล็อกแถวหมู่บ้านและเช็กว่าลงทะเบียนไปแล้วหรือยัง (1 หมู่บ้าน 1 ครั้งเท่านั้น!)
        const checkVillage = await client.query(
            `SELECT village_id, village_no, village_name, headman_account_id
             FROM villages
             WHERE village_id = $1
             FOR UPDATE`,
            [village_id]
        );
        if (checkVillage.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลหมู่บ้านที่เลือกในระบบ' });
        }
        const vRow = checkVillage.rows[0];
        if (vRow.headman_account_id) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                code: 'VILLAGE_ALREADY_REGISTERED',
                message: `หมู่ที่ ${vRow.village_no || '-'} ${vRow.village_name || ''} ลงทะเบียนในระบบแล้ว ไม่สามารถลงทะเบียนซ้ำได้`
            });
        }

        // 1. ตรวจสอบข้อมูลซ้ำ (เบอร์โทร และ บัตรประชาชน)
        const cleanCitizenId = citizen_id ? String(citizen_id).replace(/-/g, '').trim() : null;
        const checkPhone = await client.query('SELECT account_id FROM user_accounts WHERE username_phone = $1', [phone_number]);
        if (checkPhone.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'เบอร์โทรศัพท์นี้มีการลงทะเบียนแล้ว' });
        }
        if (cleanCitizenId) {
            const checkCitizen = await client.query('SELECT profile_id FROM user_profiles WHERE citizen_id = $1', [cleanCitizenId]);
            if (checkCitizen.rows.length > 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: 'เลขบัตรประชาชนนี้มีการลงทะเบียนในระบบแล้ว' });
            }
        }

        // 2. อัปเดตพิกัด (Lat/Lng) ลงในหมู่บ้านเดิมที่เลือกมา
        await client.query(`
            UPDATE villages 
            SET headman_lat = $1, headman_lng = $2 
            WHERE village_id = $3
        `, [latitude, longitude, village_id]);

        // 3. สร้าง Profile พร้อมบันทึก gender และ dob จริง
        const finalCitizenId = cleanCitizenId || `999${Math.floor(Math.random() * 10000000000).toString().padStart(10, '0')}`;
        const finalGender = gender && gender.trim() !== '' ? gender.trim() : null;
        const finalDob = dob && dob.trim() !== '' ? dob.trim() : '1900-01-01';

        const insertProfileQuery = `
            INSERT INTO user_profiles (profile_id, first_name, last_name, nickname, citizen_id, gender, dob)
            VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
            RETURNING profile_id;
        `;
        const profileResult = await client.query(insertProfileQuery, [
            first_name, last_name, nickname, finalCitizenId, finalGender, finalDob
        ]);
        const newProfileId = profileResult.rows[0].profile_id;
        const hashedPassword = await bcrypt.hash(password, 10);

        // 4. สร้าง User Account โดยผูกกับ village_id เดิมที่มีตำบลสมบูรณ์อยู่แล้ว
        const finalReferrerId = referrer_account_id && referrer_account_id.trim() !== '' ? referrer_account_id : null;
        const insertUserQuery = `
            INSERT INTO user_accounts (account_id, username_phone, password_hash, is_active, area_code, profile_id, referrer_id, role, village_id)
            VALUES (gen_random_uuid(), $1, $2, true, '100000', $3, $4, 'HEADMAN', $5)
            RETURNING account_id;
        `;
        const userResult = await client.query(insertUserQuery, [phone_number, hashedPassword, newProfileId, finalReferrerId, village_id]);
        const newAccountId = userResult.rows[0].account_id;

        // 5. อัปเดต headman_account_id กลับไปที่ตารางหมู่บ้าน
        await client.query(`
    UPDATE villages
    SET headman_account_id = $1,
        registration_status = 'REGISTERED',
        registered_at = CURRENT_TIMESTAMP
    WHERE village_id = $2
`, [newAccountId, village_id]);

        // 6. สร้าง แท็บคณะทำงาน
        await client.query(`
            INSERT INTO village_committees (committee_id, village_id, account_id, position_name, committee_name, description, assigned_at)
            VALUES (gen_random_uuid(), $1, $2, 'ผู้ใหญ่บ้าน', 'คณะกรรมการหมู่บ้าน', 'บริหารจัดการหมู่บ้าน', CURRENT_TIMESTAMP)
        `, [village_id, newAccountId]);

        // 7. บันทึกตำแหน่งลง user_positions
        let currentPositionId = null;
        const posResult = await client.query('SELECT position_id FROM sys_positions WHERE position_name = $1 LIMIT 1', ['ผู้ใหญ่บ้าน']);
        if (posResult.rows.length > 0) {
            currentPositionId = posResult.rows[0].position_id;
        } else {
            const maxId = await client.query('SELECT COALESCE(MAX(position_id), 0) + 1 as next_id FROM sys_positions WHERE position_id < 999');
            currentPositionId = maxId.rows[0].next_id;
            await client.query(`INSERT INTO sys_positions (position_id, position_name, position_level) VALUES ($1, 'ผู้ใหญ่บ้าน', 'VILLAGE')`, [currentPositionId]);
        }

        await client.query(`
            INSERT INTO user_positions (account_id, position_id, scope_type, scope_id, start_date, is_active, responsibilities) 
            VALUES ($1, $2, 'VILLAGE', $3, CURRENT_DATE, true, 'ผู้นำสูงสุดของหมู่บ้าน')
        `, [newAccountId, currentPositionId, village_id]);

        await client.query('COMMIT');
        res.json({ success: true, message: 'ลงทะเบียนสำเร็จ', village_id: village_id, account_id: newAccountId });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Registration Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});

// ==========================================
// API: ระบบจัดการข้อมูลประชากร (Households & Members)
// ==========================================

// 1. ดึงข้อมูล "บ้านทั้งหมด" ในหมู่บ้านนั้น (พร้อมนับจำนวนคนปัจจุบัน)
app.get('/api/households/:village_id', async (req, res) => {
    try {
        const { village_id } = req.params;
        const result = await pgPool.query(`
            SELECT h.*, 
                   (SELECT COUNT(*) FROM household_members m WHERE m.household_id = h.household_id) as current_count
            FROM households h
            WHERE h.village_id = $1
            ORDER BY h.house_no ASC
        `, [village_id]);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 2. เพิ่มข้อมูล "บ้านเลขที่ใหม่"
app.post('/api/households', async (req, res) => {
    try {
        const { village_id, house_no, expected_member_count } = req.body;
        const result = await pgPool.query(`
            INSERT INTO households (village_id, house_no, expected_member_count)
            VALUES ($1, $2, $3) RETURNING *
        `, [village_id, house_no, expected_member_count]);
        res.json({ success: true, message: 'เพิ่มบ้านสำเร็จ', data: result.rows[0] });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// API: แก้ไขข้อมูลบ้าน (บ้านเลขที่, จำนวนคนเป้าหมาย)
// ==========================================
app.put('/api/households/:household_id', async (req, res) => {
    try {
        const { household_id } = req.params;
        const { house_no, expected_member_count } = req.body;
        
        await pgPool.query(`
            UPDATE households 
            SET house_no = $1, 
                expected_member_count = $2
            WHERE household_id = $3
        `, [house_no, expected_member_count || 0, household_id]);
        
        res.json({ success: true, message: 'แก้ไขข้อมูลบ้านสำเร็จ' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});
// ==========================================
// 1. API: ดึงข้อมูลสมาชิกในบ้าน (ปรับให้ดึงข้อมูลได้ชัวร์ 100%)
// ==========================================
app.get('/api/household-members/:household_id', async (req, res) => {
    try {
        const { household_id } = req.params;
        const result = await pgPool.query(`
            -- ดึงข้อมูลตรงๆ จากตาราง household_members เลย เพื่อป้องกันปัญหาการ JOIN แล้วข้อมูลหาย
            SELECT *
            FROM household_members
            WHERE household_id = $1
            ORDER BY status DESC, first_name ASC
        `, [household_id]); 
        
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("Error Fetching Members:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// API: เพิ่มรายชื่อ "คน" เข้าบ้าน (แก้ไขระบบตรวจสอบความซ้ำซ้อนให้แม่นยำ)
// ==========================================
app.post('/api/household-members', async (req, res) => {
    try {
        const { 
            household_id, citizen_id, first_name, last_name, nickname, gender, date_of_birth,
            is_foreigner, passport_no, nationality, resident_type, relationship, note, status
        } = req.body;

        // 1. ทำความสะอาดค่ารหัส เพื่อป้องกันบั๊กจากการเว้นวรรค
        const cleanCitizenId = citizen_id ? String(citizen_id).trim() : null;
        const cleanPassport = passport_no ? String(passport_no).trim() : null;
        
        const idToCheck = is_foreigner ? cleanPassport : cleanCitizenId;
        const idColumn = is_foreigner ? 'passport_no' : 'citizen_id';

        if (!idToCheck || idToCheck === '') {
            return res.status(400).json({ success: false, message: 'กรุณาระบุเลขบัตรประชาชนหรือเลขพาสปอร์ต' });
        }

        // 2. ค้นหาประวัติทั้งหมดของคนนี้
        const existingRecords = await pgPool.query(`
            SELECT member_id, household_id, resident_type, status 
            FROM household_members 
            WHERE ${idColumn} = $1
        `, [idToCheck]);

        if (existingRecords.rows.length > 0) {
            
            // กฎข้อ 1: ห้ามอยู่บ้านเดิมซ้ำกันเด็ดขาด (ไม่ว่าสถานะไหนก็ตาม)
            const alreadyInThisHouse = existingRecords.rows.find(r => r.household_id === household_id);
            if (alreadyInThisHouse) {
                return res.status(400).json({ 
                    success: false, 
                    message: 'บุคคลนี้มีรายชื่ออยู่ในบ้านหลังนี้แล้ว กรุณาใช้ปุ่มแก้ไขหากต้องการเปลี่ยนแปลงข้อมูล' 
                });
            }

            // กฎข้อ 2: ถ้าพยายามจะลงทะเบียนเป็น "คนในทะเบียนบ้าน"
            if (resident_type === 'REGISTERED') {
                // ต้องเช็คว่า เขาเคยเป็นคนในทะเบียนบ้านของที่อื่น และสถานะยัง ACTIVE อยู่ไหม
                const activeRegistered = existingRecords.rows.find(r => r.resident_type === 'REGISTERED' && r.status === 'ACTIVE');
                if (activeRegistered) {
                    return res.status(400).json({ 
                        success: false, 
                        message: 'ไม่สามารถบันทึกได้! บุคคลนี้มีชื่อในทะเบียนบ้านหลักอยู่ที่บ้านหลังอื่นแล้ว (สถานะปัจจุบันอยู่)' 
                    });
                }
            }
            
            // ถ้าพยายามจะลงเป็น "ผู้เช่า (NON_REGISTERED)" 
            // เราอนุญาตให้แอดเข้าบ้านใหม่ได้ (เพราะถือว่าเขามาเช่าบ้านใหม่ แม้จะมีทะเบียนบ้านที่อื่น)
        }

        // 3. ถ้าผ่านเงื่อนไข บันทึกลงฐานข้อมูล
        const result = await pgPool.query(`
            INSERT INTO household_members (
                household_id, citizen_id, first_name, last_name, nickname, gender, date_of_birth,
                is_foreigner, passport_no, nationality, resident_type, relationship, note, status
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) 
            RETURNING *
        `, [
            household_id, cleanCitizenId, first_name, last_name, nickname, gender, date_of_birth,
            is_foreigner, cleanPassport, nationality, resident_type, relationship, note, status || 'ACTIVE'
        ]);

        res.json({ success: true, message: 'เพิ่มสมาชิกสำเร็จ', data: result.rows[0] });
    } catch (error) {
        console.error("Add Member Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========// ==========================================
// API: แก้ไขข้อมูลสมาชิกเดิม (เพิ่ม Validation ดักเลขบัตรซ้ำกับคนอื่น)
// ==========================================
app.put('/api/household-members/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { 
            citizen_id, first_name, last_name, nickname, gender, date_of_birth,
            is_foreigner, passport_no, nationality, resident_type, relationship, note, status
        } = req.body;

        // 1. ทำความสะอาดค่ารหัส (ตัดช่องว่าง) และแยกประเภทคนไทย/ต่างชาติให้ชัดเจน
        const cleanCitizenId = is_foreigner ? null : (citizen_id ? String(citizen_id).trim() : null);
        const cleanPassport = is_foreigner ? (passport_no ? String(passport_no).trim() : null) : null;
        
        const idToCheck = is_foreigner ? cleanPassport : cleanCitizenId;
        const idColumn = is_foreigner ? 'passport_no' : 'citizen_id';

        if (!idToCheck || idToCheck === '') {
            return res.status(400).json({ success: false, message: 'กรุณาระบุเลขบัตรประชาชนหรือเลขพาสปอร์ต' });
        }

        // 2. เช็คว่าข้อมูลที่แก้ไข ไปซ้ำกับ "บุคคลอื่น" ในระบบหรือไม่ (โดยยกเว้นตัวเอง id ของตัวเอง)
        const duplicateCheck = await pgPool.query(`
            SELECT member_id FROM household_members 
            WHERE ${idColumn} = $1 AND member_id != $2
        `, [idToCheck, id]);

        if (duplicateCheck.rows.length > 0) {
             return res.status(400).json({ 
                success: false, 
                message: 'ไม่สามารถแก้ไขได้! เลขบัตรประชาชนหรือพาสปอร์ตนี้ ถูกใช้งานโดยบุคคลอื่นในระบบแล้ว' 
            });
        }

        // 3. บันทึกข้อมูลที่ถูกต้องลงไป
        await pgPool.query(`
            UPDATE household_members 
            SET citizen_id = $1, first_name = $2, last_name = $3, nickname = $4, gender = $5, date_of_birth = $6,
                is_foreigner = $7, passport_no = $8, nationality = $9, resident_type = $10, relationship = $11, note = $12, status = $13
            WHERE member_id = $14
        `, [
            cleanCitizenId, first_name, last_name, nickname, gender, date_of_birth,
            is_foreigner, cleanPassport, nationality, resident_type, relationship, note, status, id
        ]);

        res.json({ success: true, message: 'แก้ไขข้อมูลสำเร็จ' });
    } catch (error) {
        console.error("Update Member Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});
// ==========================================
// API: ดึงข้อมูลสมาชิกในบ้าน (ใช้ LEFT JOIN เพื่อให้รายชื่อแสดงเสมอแม้ไม่มี Profile)
// ==========================================
app.get('/api/household-members/:household_id', async (req, res) => {
    try {
        const { household_id } = req.params;
        const result = await pgPool.query(`
            SELECT m.*, 
                   -- ดึงชื่อจากตารางหลัก m เป็นหลัก ถ้าไม่มีค่อยไปเอาจาก p (เผื่อไว้)
                   COALESCE(m.first_name, p.first_name) as first_name, 
                   COALESCE(m.last_name, p.last_name) as last_name, 
                   COALESCE(m.nickname, p.nickname) as nickname, 
                   COALESCE(m.gender, p.gender) as gender
            FROM household_members m
            LEFT JOIN user_profiles p ON m.profile_id = p.profile_id
            WHERE m.household_id = $1
            ORDER BY m.status DESC, m.first_name ASC
        `, [household_id]); 
        
        res.json({ success: true, data: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 6. แก้ไขข้อมูล "คน"
app.put('/api/household-members/:member_id', async (req, res) => {
    try {
        const { citizen_id, first_name, last_name, nickname, gender, date_of_birth } = req.body;
        const result = await pgPool.query(`
            UPDATE household_members 
            SET citizen_id = $1, first_name = $2, last_name = $3, nickname = $4, gender = $5, date_of_birth = $6
            WHERE member_id = $7 RETURNING *
        `, [citizen_id, first_name, last_name, nickname, gender, date_of_birth, req.params.member_id]);
        res.json({ success: true, message: 'แก้ไขสมาชิกสำเร็จ', data: result.rows[0] });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});
// ==========================================
// API: อัปเดตสถานะสมาชิก (ACTIVE -> INACTIVE)
// ==========================================
app.put('/api/household-members/:member_id/status', async (req, res) => {
    try {
        const { member_id } = req.params;
        const { status } = req.body; // รับค่า 'ACTIVE' หรือ 'INACTIVE'
        
        await pgPool.query(`
            UPDATE household_members 
            SET status = $1 
            WHERE member_id = $2
        `, [status, member_id]);
        
        res.json({ success: true, message: 'อัปเดตสถานะสำเร็จ' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// 2. API: ดึงข้อมูลพื้นที่แบบเต็ม (แก้ปัญหาตำบลขึ้น ไม่ระบุ)
// ==========================================
app.get('/api/location-context/:village_id', async (req, res) => {
    try {
        const { village_id } = req.params;
        const result = await pgPool.query(`
            SELECT v.village_no, v.village_name, 
                   COALESCE(t.tambon_name_th, 'ไม่ระบุ') AS tambon_name_th, 
                   COALESCE(a.amphure_name_th, 'ไม่ระบุ') AS amphure_name_th, 
                   COALESCE(p.province_name_th, 'ไม่ระบุ') AS province_name_th
            FROM villages v
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures a ON t.amphure_id = a.amphure_id
            LEFT JOIN sys_provinces p ON a.province_id = p.province_id
            WHERE v.village_id = $1
        `, [village_id]);
        
        if (result.rows.length > 0) {
            res.json({ success: true, data: result.rows[0] });
        } else {
            res.json({ success: false, message: 'ไม่พบข้อมูลพื้นที่' });
        }
    } catch (error) {
        console.error("Error fetching location:", error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// API: ดึงรายชื่อคณะทำงานและผู้นำชุมชน (Community Committees)
// ==========================================
app.get('/api/community-committees/:village_id', async (req, res) => {
    try {
        const { village_id } = req.params;
        
        // หมายเหตุ: ตรวจสอบชื่อตารางในคำสั่ง SQL ให้ตรงกับฐานข้อมูล Neon ของคุณ
        // จากโปรเจกต์ของคุณ ตารางอาจชื่อ user_positions, committee_profiles หรือ community_committees
        
        const result = await pgPool.query(`
            SELECT * 
            FROM committee_profiles 
            WHERE village_id = $1
            ORDER BY created_at ASC
        `, [village_id]);
        
        /* 
        // 💡 ถ้าคุณมีการแยกตารางตำแหน่ง (sys_positions) ให้เปิดใช้ SQL ตัวนี้แทนครับ:
        const result = await pgPool.query(\`
            SELECT up.*, sp.position_name 
            FROM user_positions up
            LEFT JOIN sys_positions sp ON up.position_id = sp.position_id
            WHERE up.village_id = $1
            ORDER BY sp.level ASC, up.created_at ASC
        \`, [village_id]);
        */

        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error("API Error (community-committees):", error);
        res.status(500).json({ success: false, message: error.message });
    }
});


// ==========================================
// 1. แยกจังหวัด / ยกฐานะอำเภอเป็นจังหวัด (สร้างจังหวัดใหม่ + ย้ายอำเภอ)
// ==========================================
app.post('/api/area/restructure-province', async (req, res) => {
    const { new_province_name, amphure_codes } = req.body;
    if (!new_province_name || !amphure_codes || amphure_codes.length === 0) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อจังหวัดใหม่และเลือกอำเภออย่างน้อย 1 อำเภอ' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // สร้างรหัสจังหวัดใหม่ และดึง country_id เดิม
        const maxRes = await client.query(`
            SELECT COALESCE(MAX(NULLIF(regexp_replace(province_code, '\\D', '', 'g'), '')::int), 90) + 1 AS next_code,
                   (SELECT country_id FROM sys_provinces LIMIT 1) AS country_id
            FROM sys_provinces
        `);
        const newProvinceCode = String(maxRes.rows[0].next_code);
        const countryId = maxRes.rows[0].country_id;

        // 1. เพิ่มจังหวัดใหม่ (ให้ SERIAL สร้าง province_id อัตโนมัติ)
        const insertRes = await client.query(
            `INSERT INTO sys_provinces (country_id, province_code, province_name_th)
             VALUES ($1, $2, $3) RETURNING province_id`,
            [countryId, newProvinceCode, new_province_name.trim()]
        );
        const newProvinceId = insertRes.rows[0].province_id;

        // 2. ย้ายอำเภอที่เลือกมาสังกัดจังหวัดใหม่ (ใช้ province_id)
        await client.query(
            'UPDATE sys_amphures SET province_id = $1 WHERE amphure_code = ANY($2)',
            [newProvinceId, amphure_codes.map(String)]
        );

        await client.query('COMMIT');
        res.json({ success: true, message: `สร้างจังหวัด "${new_province_name}" และย้าย ${amphure_codes.length} อำเภอสำเร็จ!` });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Restructure Province Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 2. แยกอำเภอ / ยกฐานะตำบลเป็นอำเภอ (สร้างอำเภอใหม่ + ย้ายตำบล)
// ==========================================
app.post('/api/area/restructure-amphure', async (req, res) => {
    const { target_province_code, new_amphure_name, tambon_ids } = req.body;
    if (!target_province_code || !new_amphure_name || !tambon_ids || tambon_ids.length === 0) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกข้อมูลให้ครบและเลือกตำบลอย่างน้อย 1 ตำบล' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // หา province_id จาก province_code ที่ส่งมา
        const provRes = await client.query(
            'SELECT province_id FROM sys_provinces WHERE province_code = $1 LIMIT 1',
            [String(target_province_code)]
        );
        if (provRes.rows.length === 0) throw new Error('ไม่พบข้อมูลจังหวัดต้นทาง');
        const targetProvinceId = provRes.rows[0].province_id;

        const maxRes = await client.query(`
            SELECT COALESCE(MAX(NULLIF(regexp_replace(amphure_code, '\\D', '', 'g'), '')::int), 9000) + 1 AS next_code
            FROM sys_amphures
        `);
        const newAmphureCode = String(maxRes.rows[0].next_code);

        // 1. เพิ่มอำเภอใหม่ (ให้ SERIAL สร้าง amphure_id อัตโนมัติ)
        const insertRes = await client.query(
            `INSERT INTO sys_amphures (province_id, amphure_code, amphure_name_th)
             VALUES ($1, $2, $3) RETURNING amphure_id`,
            [targetProvinceId, newAmphureCode, new_amphure_name.trim()]
        );
        const newAmphureId = insertRes.rows[0].amphure_id;

        // 2. ย้ายตำบลที่เลือกมาสังกัดอำเภอใหม่ (ใช้ amphure_id)
        await client.query(
            'UPDATE sys_tambons SET amphure_id = $1 WHERE tambon_id = ANY($2)',
            [newAmphureId, tambon_ids]
        );

        await client.query('COMMIT');
        res.json({ success: true, message: `สร้างอำเภอ "${new_amphure_name}" และย้าย ${tambon_ids.length} ตำบลสำเร็จ!` });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Restructure Amphure Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 3. แยกตำบล / ยกฐานะหมู่บ้านเป็นตำบล (สร้างรหัสเข้ากลุ่ม เช่น 670608)
// ==========================================
app.post('/api/area/restructure-tambon', async (req, res) => {
    const { target_amphure_code, new_tambon_name, village_ids } = req.body;
    if (!target_amphure_code || !new_tambon_name || !village_ids || village_ids.length === 0) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกข้อมูลให้ครบและเลือกหมู่บ้านอย่างน้อย 1 หมู่บ้าน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. หา amphure_id จาก amphure_code ที่ส่งมา
        const ampRes = await client.query(
            'SELECT amphure_id FROM sys_amphures WHERE amphure_code = $1 LIMIT 1',
            [String(target_amphure_code)]
        );
        if (ampRes.rows.length === 0) throw new Error('ไม่พบข้อมูลอำเภอต้นทาง');
        const targetAmphureId = ampRes.rows[0].amphure_id;

        // 2. หาเลข tambon_id สูงสุด "เฉพาะในอำเภอนี้" แล้ว +1 (เช่น 670607 -> 670608)
        const maxRes = await client.query(`
            SELECT COALESCE(MAX(tambon_id), $1 * 100) + 1 AS next_id,
                   COALESCE((SELECT zip_code FROM sys_tambons WHERE amphure_id = $1 LIMIT 1), '00000') AS zip_code
            FROM sys_tambons
            WHERE amphure_id = $1
        `, [targetAmphureId]);

        const newTambonId = parseInt(maxRes.rows[0].next_id, 10);
        const newTambonCode = String(newTambonId);
        const zipCode = maxRes.rows[0].zip_code;

        // 3. เพิ่มตำบลใหม่ โดยระบุ tambon_id และ tambon_code ให้เข้ากลุ่มเดียวกัน
        await client.query(
            `INSERT INTO sys_tambons (tambon_id, amphure_id, tambon_code, tambon_name_th, zip_code)
             VALUES ($1, $2, $3, $4, $5)`,
            [newTambonId, targetAmphureId, newTambonCode, new_tambon_name.trim(), zipCode]
        );

        // 4. ย้ายหมู่บ้านที่เลือกมาสังกัดตำบลใหม่
        await client.query(
            'UPDATE villages SET tambon_id = $1 WHERE village_id = ANY($2)',
            [newTambonId, village_ids]
        );

        await client.query('COMMIT');
        res.json({ success: true, message: `สร้างตำบล "${new_tambon_name}" (รหัส ${newTambonCode}) และย้าย ${village_ids.length} หมู่บ้านสำเร็จ!` });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Restructure Tambon Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});
// ==========================================
// 4. ย้ายรายการไปสังกัดพื้นที่เดิมที่มีอยู่แล้ว (ย้ายกลับ / ย้ายข้ามเขต)
// ==========================================
app.post('/api/area/move-to-existing', async (req, res) => {
    const { level, item_ids, target_parent_id } = req.body;
    // level: 'tambon' (ย้ายหมู่บ้านไปตำบลเดิม), 'amphure' (ย้ายตำบลไปอำเภอเดิม), 'province' (ย้ายอำเภอไปจังหวัดเดิม)
    if (!level || !item_ids || item_ids.length === 0 || !target_parent_id) {
        return res.status(400).json({ success: false, message: 'กรุณาเลือกรายการและพื้นที่ปลายทางให้ครบ' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        if (level === 'tambon') {
            // ย้ายหมู่บ้าน -> ไปตำบลที่มีอยู่แล้ว
            await client.query(
                'UPDATE villages SET tambon_id = $1 WHERE village_id = ANY($2)',
                [target_parent_id, item_ids]
            );
        } else if (level === 'amphure') {
            // ย้ายตำบล -> ไปอำเภอที่มีอยู่แล้ว
            const ampRes = await client.query('SELECT amphure_id FROM sys_amphures WHERE amphure_code = $1 LIMIT 1', [String(target_parent_id)]);
            if (ampRes.rows.length === 0) throw new Error('ไม่พบอำเภอปลายทาง');
            await client.query(
                'UPDATE sys_tambons SET amphure_id = $1 WHERE tambon_id = ANY($2)',
                [ampRes.rows[0].amphure_id, item_ids]
            );
        } else if (level === 'province') {
            // ย้ายอำเภอ -> ไปจังหวัดที่มีอยู่แล้ว
            const provRes = await client.query('SELECT province_id FROM sys_provinces WHERE province_code = $1 LIMIT 1', [String(target_parent_id)]);
            if (provRes.rows.length === 0) throw new Error('ไม่พบจังหวัดปลายทาง');
            await client.query(
                'UPDATE sys_amphures SET province_id = $1 WHERE amphure_code = ANY($2)',
                [provRes.rows[0].province_id, item_ids.map(String)]
            );
        }

        await client.query('COMMIT');
        res.json({ success: true, message: `ย้าย ${item_ids.length} รายการไปยังพื้นที่ปลายทางสำเร็จ!` });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Move to existing Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 5. ลบตำบล หรือ อำเภอ (ลบได้เฉพาะเมื่อไม่มีข้อมูลลูกค้างอยู่)
// ==========================================
app.delete('/api/area/delete-empty', async (req, res) => {
    const { level, id } = req.body; // level: 'tambon' หรือ 'amphure'
    if (!level || !id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        if (level === 'tambon') {
            const check = await client.query('SELECT COUNT(*)::int AS cnt FROM villages WHERE tambon_id = $1', [id]);
            if (check.rows[0].cnt > 0) {
                return res.status(400).json({ success: false, message: `ไม่สามารถลบได้ เนื่องจากยังมีหมู่บ้านสังกัดอยู่ ${check.rows[0].cnt} หมู่บ้าน กรุณาย้ายออกก่อน` });
            }
            await client.query('DELETE FROM sys_tambons WHERE tambon_id = $1', [id]);
            return res.json({ success: true, message: 'ลบรายชื่อตำบลสำเร็จ!' });
        }

        if (level === 'amphure') {
            const ampRes = await client.query('SELECT amphure_id FROM sys_amphures WHERE amphure_code = $1 LIMIT 1', [String(id)]);
            if (ampRes.rows.length === 0) return res.status(404).json({ success: false, message: 'ไม่พบอำเภอนี้' });
            const amphureId = ampRes.rows[0].amphure_id;

            const check = await client.query('SELECT COUNT(*)::int AS cnt FROM sys_tambons WHERE amphure_id = $1', [amphureId]);
            if (check.rows[0].cnt > 0) {
                return res.status(400).json({ success: false, message: `ไม่สามารถลบได้ เนื่องจากยังมีตำบลสังกัดอยู่ ${check.rows[0].cnt} ตำบล กรุณาย้ายออกก่อน` });
            }
            await client.query('DELETE FROM sys_amphures WHERE amphure_id = $1', [amphureId]);
            return res.json({ success: true, message: 'ลบรายชื่ออำเภอสำเร็จ!' });
        }
    } catch (error) {
        console.error('Delete Empty Area Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});


// ==========================================
// 1. ดึงสถิติภาพรวมพื้นที่ทั้งประเทศ (สำหรับหน้า AddVillageMaster)
// ==========================================
app.get('/api/area/village-stats', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT
                (SELECT COUNT(*)::int FROM sys_provinces) AS total_provinces,
                (SELECT COUNT(*)::int FROM sys_amphures) AS total_amphures,
                (SELECT COUNT(*)::int FROM sys_tambons) AS total_tambons,
                (SELECT COUNT(*)::int FROM villages) AS total_villages,
                (SELECT COUNT(DISTINCT tambon_id)::int FROM villages) AS tambons_with_villages,
                (SELECT COUNT(DISTINCT t.amphure_id)::int 
                 FROM villages v 
                 JOIN sys_tambons t ON v.tambon_id = t.tambon_id) AS amphures_with_villages,
                (SELECT COUNT(DISTINCT LEFT(a.amphure_code, 2))::int 
                 FROM villages v 
                 JOIN sys_tambons t ON v.tambon_id = t.tambon_id
                 JOIN sys_amphures a ON t.amphure_id = a.amphure_id) AS provinces_with_villages
        `);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Village Stats Error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ==========================================
// 2. ดึงรายชื่อตำบลพร้อมนับจำนวนหมู่บ้านที่มีอยู่แล้ว
// ==========================================
app.get('/api/sys-tambons-with-count/:amphureCode', async (req, res) => {
    try {
        const aCode = req.params.amphureCode;
        const result = await pgPool.query(`
            SELECT t.tambon_id, t.tambon_name_th, COUNT(v.village_id)::int AS village_count
            FROM sys_tambons t
            JOIN sys_amphures a ON t.amphure_id = a.amphure_id
            LEFT JOIN villages v ON t.tambon_id = v.tambon_id
            WHERE a.amphure_code = $1
            GROUP BY t.tambon_id, t.tambon_name_th
            ORDER BY t.tambon_name_th ASC
        `, [String(aCode)]);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// แก้ไข หมู่ที่ / ชื่อหมู่บ้าน (ปลอดภัย ไม่กระทบบ้านเลขที่และประชากร)
// ==========================================
app.put('/api/villages/:villageId', async (req, res) => {
    const { villageId } = req.params;
    const { village_no, village_name } = req.body;

    if (!village_name || !village_name.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อหมู่บ้าน' });
    }

    try {
        const result = await pgPool.query(
            `UPDATE villages 
             SET village_no = $1, village_name = $2 
             WHERE village_id = $3 
             RETURNING village_id, village_no, village_name`,
            [village_no ? String(village_no).trim() : '', village_name.trim(), villageId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลหมู่บ้านนี้' });
        }

        res.json({ success: true, message: 'แก้ไขข้อมูลหมู่บ้านสำเร็จ!', data: result.rows[0] });
    } catch (err) {
        console.error('Update Village Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});
// ==========================================
// โครงสร้างการแยก ย้าย แยกตำบล / ยกฐานะหมู่บ้านเป็นตำบล (สร้างตำบลใหม่ + ย้ายหมู่บ้าน)
// ==========================================



// =========================================================================
// 📝 API ลงทะเบียนประชาชน (ยืนยันหมู่บ้านจากผู้ใหญ่บ้าน + ค้นหาบ้านเลขที่ + สิทธิ์ CITIZEN_FREE)
// =========================================================================

// 1. ดึงข้อมูลหมู่บ้านและข้อมูลผู้ใหญ่บ้าน (ชื่อ นามสกุล ชื่อเล่น รูปโปรไฟล์)
app.get('/api/public/village-headman/:villageId', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT 
                v.village_id, v.village_no, v.village_name,
                t.tambon_name_th, am.amphure_name_th, pr.province_name_th,
                hp.first_name AS headman_first_name,
                hp.last_name AS headman_last_name,
                hp.nickname AS headman_nickname,
                (
                    SELECT hcpm.image_url
                    FROM citizen_profiles_media hcpm
                    WHERE hcpm.profile_id = ha.profile_id AND hcpm.is_active = true
                    LIMIT 1
                ) AS headman_image
            FROM villages v
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            LEFT JOIN user_accounts ha ON v.headman_account_id = ha.account_id
            LEFT JOIN user_profiles hp ON ha.profile_id = hp.profile_id
            WHERE v.village_id = $1
        `, [req.params.villageId]);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลหมู่บ้านนี้' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Get Village Headman Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. ค้นหารายชื่อประชาชนจาก หมู่บ้าน + บ้านเลขที่ (ดึงจาก households + household_members และไม่ส่งเลขบัตร/พาสปอร์ต)
app.get('/api/public/search-citizens-by-house', async (req, res) => {
    const { village_id, house_no } = req.query;
    if (!village_id || !house_no || !house_no.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาเลือกหมู่บ้านและกรอกบ้านเลขที่' });
    }

    try {
        const result = await pgPool.query(`
            SELECT 
                hm.member_id,
                hm.first_name,
                hm.last_name,
                hm.nickname,
                h.house_no,
                CASE WHEN hm.account_id IS NOT NULL THEN true ELSE false END AS already_registered
            FROM household_members hm
            JOIN households h ON hm.household_id = h.household_id
            WHERE h.village_id = $1
              AND TRIM(h.house_no) = TRIM($2)
              AND COALESCE(hm.status, 'ACTIVE') = 'ACTIVE'
            ORDER BY hm.is_head_of_household DESC, hm.first_name ASC
        `, [village_id, house_no.trim()]);

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Search Citizens By House Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. บันทึกการลงทะเบียนประชาชน (สร้าง user_profiles + user_accounts + ผูกกลับ household_members.account_id)
app.post('/api/register-citizen', async (req, res) => {
    const { member_id, village_id, username_phone, password, referred_by } = req.body;

    if (!member_id || !village_id || !username_phone || !password) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกข้อมูลให้ครบถ้วน' });
    }

    const cleanPhone = String(username_phone).trim().replace(/[^0-9]/g, '');
    if (cleanPhone.length < 9) {
        return res.status(400).json({ success: false, message: 'รูปแบบเบอร์โทรศัพท์ไม่ถูกต้อง' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. ตรวจสอบเบอร์โทรซ้ำ
        const phoneCheck = await client.query(
            `SELECT account_id FROM user_accounts WHERE username_phone = $1`,
            [cleanPhone]
        );
        if (phoneCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'เบอร์โทรศัพท์นี้ถูกลงทะเบียนในระบบแล้ว' });
        }

        // 2. ดึงข้อมูลสมาชิกจาก household_members + households
        const memberRes = await client.query(`
            SELECT hm.*, h.house_no, h.village_id,
                   COALESCE(v.tambon_id::text, '000000') AS area_code,
                   (SELECT COUNT(*) FROM household_members WHERE household_id = h.household_id) AS member_count
            FROM household_members hm
            JOIN households h ON hm.household_id = h.household_id
            LEFT JOIN villages v ON h.village_id = v.village_id
            WHERE hm.member_id = $1
        `, [member_id]);

        if (memberRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลรายชื่อในทะเบียนบ้าน' });
        }

        const member = memberRes.rows[0];
        if (member.account_id) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'รายชื่อนี้มีการลงทะเบียนบัญชีผู้ใช้งานไปแล้ว' });
        }

        // 3. ค้นหาหรือสร้าง user_profiles (ป้องกันซ้ำจาก citizen_id)
        let profileId = null;
        if (member.citizen_id && member.citizen_id.trim()) {
            const existProfile = await client.query(
                `SELECT profile_id FROM user_profiles WHERE citizen_id = $1 LIMIT 1`,
                [member.citizen_id.trim()]
            );
            if (existProfile.rows.length > 0) {
                profileId = existProfile.rows[0].profile_id;
            }
        }

        if (!profileId) {
            const newProfile = await client.query(`
                INSERT INTO user_profiles (first_name, last_name, nickname, dob, citizen_id, gender, house_no)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
                RETURNING profile_id
            `, [
                member.first_name,
                member.last_name,
                member.nickname || null,
                member.date_of_birth || null,
                member.citizen_id || member.passport_no || null,
                member.gender || null,
                member.house_no || null
            ]);
            profileId = newProfile.rows[0].profile_id;
        }

        // 4. สร้างบัญชีใน user_accounts (ผูกสิทธิ์เริ่มต้น CITIZEN_FREE)
        const passwordHash = await bcrypt.hash(password, 10);
        const myReferralCode = `BR${cleanPhone.slice(-6)}${Math.floor(10 + Math.random() * 90)}`;

        const insertAcc = await client.query(`
            INSERT INTO user_accounts (
                profile_id, username_phone, password_hash, village_id, area_code,
                household_member_count, role, tier_code, community_score,
                is_active, referred_by, referral_code
            ) VALUES ($1, $2, $3, $4, $5, $6, 'CITIZEN', 'CITIZEN_FREE', 0, true, $7, $8)
            RETURNING account_id, username_phone, village_id, tier_code, referral_code
        `, [
            profileId,
            cleanPhone,
            passwordHash,
            member.village_id || village_id,
            member.area_code || '000000',
            Number(member.member_count) || 1,
            referred_by ? String(referred_by).trim() : null,
            myReferralCode
        ]);

        const newAccountId = insertAcc.rows[0].account_id;

        // 5. ผูก account_id กลับไปที่ household_members เพื่อให้รู้ว่าลงทะเบียนแล้ว
        await client.query(
            `UPDATE household_members SET account_id = $1 WHERE member_id = $2`,
            [newAccountId, member_id]
        );

        await client.query('COMMIT');
        res.json({
            success: true,
            message: 'ลงทะเบียนสำเร็จ! คุณสามารถเข้าสู่ระบบด้วยเบอร์โทรศัพท์และรหัสผ่านได้ทันที',
            data: insertAcc.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Register Citizen Error:', err);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการลงทะเบียน: ' + err.message });
    } finally {
        client.release();
    }
});

// ==========================================

//API ADMIN  เริ่ม
// 1. Middleware ตรวจ Token สำหรับหน้า Admin / Employee
// ==========================================
const verifyAdminToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'กรุณาเข้าสู่ระบบก่อนใช้งาน' });

    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) return res.status(403).json({ success: false, message: 'Token หมดอายุหรือไม่ถูกต้อง' });
        req.adminUser = decoded;
        next();
    });
};
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกชื่อผู้ใช้งานและรหัสผ่าน' });
    }

    try {
        // 1. ดึงข้อมูลบุคคล
        const userQuery = await pgPool.query(`
            SELECT 
                ua.account_id, ua.profile_id, ua.username_phone, ua.password_hash,
                ua.role, ua.area_code, ua.is_active,
                up.first_name, up.last_name, up.nickname
            FROM user_accounts ua
            JOIN user_profiles up ON ua.profile_id = up.profile_id
            WHERE ua.username_phone = $1
            LIMIT 1
        `, [username.trim()]);

        if (userQuery.rows.length === 0) {
            return res.status(401).json({ success: false, message: 'ไม่พบรหัสผู้ใช้งานนี้ในระบบ' });
        }

        const user = userQuery.rows[0];
        if (!user.is_active) {
            return res.status(403).json({ success: false, message: 'บัญชีนี้ถูกระงับการใช้งาน' });
        }

        const isMatch = await bcrypt.compare(password, user.password_hash);
        if (!isMatch) {
            return res.status(401).json({ success: false, message: 'รหัสผ่านไม่ถูกต้อง' });
        }

        // 2. ดึงเฉพาะตำแหน่งที่ยังเปิดใช้งานอยู่ (is_active = true)
        const posQuery = await pgPool.query(`
            SELECT sp.position_id, sp.position_name, sp.position_level, sp.dept_id AS department_id
            FROM user_positions upos
            JOIN sys_positions sp ON upos.position_id = sp.position_id
            WHERE upos.account_id = $1 AND COALESCE(upos.is_active, true) = true
        `, [user.account_id]);

        const activePositionIds = posQuery.rows.map(r => r.position_id);

        // 3. ดึงสิทธิ์ทั้งหมด (รองรับทั้ง Super Admin, ตารางเดิม position_permissions และตารางสิทธิ์เมนู sys_menu_permissions)
        const isSuperAdmin = user.username_phone === '0000000000' || (user.role || '').toUpperCase() === 'SUPER_ADMIN';
        let permissions = [];
        let adminMenuPermissions = [];

        if (isSuperAdmin) {
            const allPerm = await pgPool.query('SELECT permission_code FROM sys_permissions').catch(() => ({ rows: [] }));
            permissions = ['*', ...allPerm.rows.map(r => r.permission_code)];
        } else if (activePositionIds.length > 0) {
            // 3.1 สิทธิ์จากตารางเดิม
            const permQuery = await pgPool.query(`
                SELECT DISTINCT p.permission_code
                FROM position_permissions pp
                JOIN sys_permissions p ON pp.permission_id = p.permission_id
                WHERE pp.position_id = ANY($1::int[])
            `, [activePositionIds]).catch(() => ({ rows: [] }));
            permissions = permQuery.rows.map(r => r.permission_code);

            // 3.2 สิทธิ์รายเมนู (ดู / เพิ่ม / แก้ไข / ลบ / อนุมัติ) สำหรับ src/utils/permissions.js
            const menuPermQuery = await pgPool.query(`
                SELECT mp.menu_id, m.menu_path, m.menu_name,
                       BOOL_OR(COALESCE(mp.can_view, false)) AS can_view,
                       BOOL_OR(COALESCE(mp.can_create, false)) AS can_create,
                       BOOL_OR(COALESCE(mp.can_edit, false)) AS can_edit,
                       BOOL_OR(COALESCE(mp.can_delete, false)) AS can_delete,
                       BOOL_OR(COALESCE(mp.can_approve, false)) AS can_approve
                FROM sys_menu_permissions mp
                LEFT JOIN sys_menus m ON mp.menu_id = m.menu_id
                WHERE mp.position_id = ANY($1::int[])
                GROUP BY mp.menu_id, m.menu_path, m.menu_name
            `, [activePositionIds]).catch(() => ({ rows: [] }));
            adminMenuPermissions = menuPermQuery.rows;
        }

        // 4. อนุญาตให้เข้าหลังบ้านได้ถ้าเป็น Super Admin หรือมีตำแหน่งที่อนุมัติแล้ว (ACTIVE)
        const hasAdminAccess = isSuperAdmin || permissions.length > 0 || adminMenuPermissions.length > 0 || activePositionIds.length > 0;
        if (!hasAdminAccess) {
            return res.status(403).json({ success: false, message: 'บัญชีนี้ยังไม่ได้รับกำหนดสิทธิ์เข้าใช้งานระบบหลังบ้าน' });
        }

        // 5. สร้าง Token พร้อมฝัง permissions
        const token = jwt.sign(
            {
                account_id: user.account_id,
                profile_id: user.profile_id,
                username: user.username_phone,
                is_super_admin: isSuperAdmin,
                permissions
            },
            JWT_SECRET,
            { expiresIn: '12h' }
        );

        res.json({
            success: true,
            message: 'เข้าสู่ระบบสำเร็จ',
            token,
            user: {
                account_id: user.account_id,
                profile_id: user.profile_id,
                username: user.username_phone,
                full_name: `${user.first_name} ${user.last_name}`.trim(),
                area_code: user.area_code,
                is_super_admin: isSuperAdmin,
                positions: posQuery.rows,
                permissions,
                adminMenuPermissions // <-- ส่งให้ src/utils/permissions.js เช็กปุ่ม เพิ่ม/แก้ไข/ลบ ตั้งแต่ Login
            }
        });
    } catch (err) {
        console.error('Admin Login Error:', err);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดที่เซิร์ฟเวอร์: ' + err.message });
    }
});
// ==========================================
// API ภาพรวมระบบ (Admin Dashboard Overview)
// ==========================================
app.get('/api/admin/dashboard/overview', verifyAdminToken, async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT
                (SELECT COUNT(*)::int FROM user_accounts) AS total_accounts,
                (SELECT COUNT(*)::int FROM user_accounts WHERE is_active = true) AS active_accounts,
                (SELECT COUNT(*)::int FROM households) AS total_households,
                (SELECT COUNT(*)::int FROM household_members) AS total_members,
                (SELECT COUNT(*)::int FROM sys_provinces) AS total_provinces,
                (SELECT COUNT(*)::int FROM sys_amphures) AS total_amphures,
                (SELECT COUNT(*)::int FROM sys_tambons) AS total_tambons,
                (SELECT COUNT(*)::int FROM villages) AS total_villages,
                (SELECT COUNT(DISTINCT tambon_id)::int FROM villages) AS tambons_with_villages
        `);

        res.json({
            success: true,
            data: result.rows[0]
        });
    } catch (err) {
        console.error('Admin Dashboard Overview Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// API ดึงรายชื่อผู้ใช้งานทั้งหมด พร้อมตำแหน่ง (แยกสิทธิ์)
// ==========================================
app.get('/api/admin/users', verifyAdminToken, async (req, res) => {
    try {
        const usersQuery = await pgPool.query(`
            SELECT 
                ua.account_id,
                ua.username_phone,
                ua.role,
                ua.area_code,
                ua.is_active,
                ua.created_at,
                up.first_name,
                up.last_name,
                up.nickname,
                COALESCE(
                    json_agg(
                        json_build_object(
                            'position_id', sp.position_id,
                            'position_name', sp.position_name,
                            'position_level', sp.position_level
                        )
                    ) FILTER (WHERE sp.position_id IS NOT NULL),
                    '[]'
                ) AS positions
            FROM user_accounts ua
            JOIN user_profiles up ON ua.profile_id = up.profile_id
            LEFT JOIN user_positions upos ON ua.account_id = upos.account_id
            LEFT JOIN sys_positions sp ON upos.position_id = sp.position_id
            GROUP BY ua.account_id, up.profile_id
            ORDER BY ua.created_at DESC
        `);

        // ดึงรายชื่อตำแหน่งทั้งหมดที่มีในระบบ เพื่อนำไปสร้างปุ่มกรอง
        const positionsQuery = await pgPool.query(`
            SELECT position_id, position_name, position_level
            FROM sys_positions
            ORDER BY position_id ASC
        `);

        res.json({
            success: true,
            users: usersQuery.rows,
            positions: positionsQuery.rows
        });
    } catch (err) {
        console.error('Get Admin Users Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// ==========================================
// 1. เพิ่มตำแหน่งใหม่ (sys_positions)
// ==========================================
app.post('/api/admin/positions', verifyAdminToken, async (req, res) => {
    const { position_name, position_level } = req.body;
    if (!position_name || !position_name.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อตำแหน่ง' });
    }
    try {
        const result = await pgPool.query(
            `INSERT INTO sys_positions (position_name, position_level)
             VALUES ($1, $2)
             RETURNING position_id, position_name, position_level`,
            [position_name.trim(), (position_level || 'LOCAL').trim()]
        );
        res.json({ success: true, message: 'เพิ่มตำแหน่งสำเร็จ', data: result.rows[0] });
    } catch (err) {
        console.error('Add Position Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 2. แก้ไขชื่อ / ระดับตำแหน่ง (sys_positions)
// ==========================================
app.put('/api/admin/positions/:positionId', verifyAdminToken, async (req, res) => {
    const { positionId } = req.params;
    const { position_name, position_level } = req.body;
    if (!position_name || !position_name.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อตำแหน่ง' });
    }
    try {
        const result = await pgPool.query(
            `UPDATE sys_positions
             SET position_name = $1, position_level = $2
             WHERE position_id = $3
             RETURNING position_id, position_name, position_level`,
            [position_name.trim(), (position_level || 'LOCAL').trim(), positionId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบตำแหน่งนี้ในระบบ' });
        }
        res.json({ success: true, message: 'แก้ไขตำแหน่งสำเร็จ', data: result.rows[0] });
    } catch (err) {
        console.error('Update Position Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 3. ลบตำแหน่ง (ลบได้เฉพาะตำแหน่งที่ยังไม่มีคนถืออยู่ เพื่อความปลอดภัย)
// ==========================================
app.delete('/api/admin/positions/:positionId', verifyAdminToken, async (req, res) => {
    const { positionId } = req.params;
    try {
        // เช็กก่อนว่ามีผู้ใช้งานถือตำแหน่งนี้อยู่หรือไม่
        const checkUser = await pgPool.query(
            'SELECT COUNT(*)::int AS cnt FROM user_positions WHERE position_id = $1',
            [positionId]
        );
        if (checkUser.rows[0].cnt > 0) {
            return res.status(400).json({
                success: false,
                message: `ไม่สามารถลบได้ เนื่องจากมีผู้ใช้งานถือตำแหน่งนี้อยู่ ${checkUser.rows[0].cnt} คน`
            });
        }

        // ลบสิทธิ์ที่ผูกกับตำแหน่งนี้ก่อน (ถ้ามี) แล้วค่อยลบตำแหน่ง
        await pgPool.query('DELETE FROM position_permissions WHERE position_id = $1', [positionId]);
        await pgPool.query('DELETE FROM sys_positions WHERE position_id = $1', [positionId]);

        res.json({ success: true, message: 'ลบตำแหน่งสำเร็จ' });
    } catch (err) {
        console.error('Delete Position Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 1. ดึงเมนูหลังบ้านตามสิทธิ์ Matrix 4 มิติ (EMP_ADMIN) + จัดกลุ่มตามกรุ๊ปเมนู
// ==========================================
app.get('/api/admin/my-menus', verifyAdminToken, async (req, res) => {
    const client = await pgPool.connect();
    try {
        const user = req.adminUser;
        const appCode = 'EMP_ADMIN';
        const isSuperAdmin = Boolean(user.is_super_admin);

        // 1. ดึงตำแหน่ง + หน่วยงาน + แผนก ที่ Active อยู่จริงของพนักงานคนนี้
        const posRes = await client.query(`
            SELECT 
                sp.position_id,
                COALESCE(up.org_id, sp.org_id) AS org_id,
                COALESCE(up.dept_id, sp.dept_id) AS dept_id
            FROM user_positions up
            JOIN sys_positions sp ON up.position_id = sp.position_id
            WHERE up.account_id = $1
              AND up.is_active = TRUE
              AND (up.end_date IS NULL OR up.end_date >= CURRENT_DATE)
        `, [user.account_id]);

        const userPositions = posRes.rows;

        // 2. ดึงเมนูหลังบ้านทั้งหมดที่เปิดใช้งานอยู่ (ทั้งเมนูและกรุ๊ปต้อง is_active = true)
        const menuRes = await client.query(`
            SELECT 
                m.menu_id,
                m.menu_name,
                COALESCE(m.route_path, m.path) AS route_path,
                m.icon_name,
                m.display_order,
                mg.group_id,
                COALESCE(mg.group_name, 'ระบบจัดการหลังบ้าน') AS group_name,
                mg.display_order AS group_order
            FROM sys_menus m
            JOIN sys_menu_groups mg ON m.group_id = mg.group_id
            WHERE m.app_code = $1
              AND m.is_active = TRUE
              AND COALESCE(mg.is_active, TRUE) = TRUE
            ORDER BY mg.display_order ASC NULLS LAST, m.display_order ASC NULLS LAST, m.menu_id ASC
        `, [appCode]);

        // 3. ดึงสิทธิ์ Matrix ทั้งหมดของ EMP_ADMIN
        const matrixRes = await client.query(`
            SELECT menu_id, org_id, dept_id, position_id,
                   can_view, can_create, can_edit, can_delete, can_approve
            FROM sys_menu_permissions
            WHERE app_code = $1 AND is_active = TRUE
        `, [appCode]);

        const matrixRows = matrixRes.rows;
        const permissionsMap = {};
        const allowedMenus = [];

        for (const m of menuRes.rows) {
            if (isSuperAdmin) {
                const fullPerm = { can_view: true, can_create: true, can_edit: true, can_delete: true, can_approve: true };
                permissionsMap[m.route_path] = fullPerm;
                allowedMenus.push({ ...m, permissions: fullPerm });
                continue;
            }

            // คัดเฉพาะกฎ Matrix ที่ตรงกับเมนูนี้ และตรงกับ (หน่วยงาน / แผนก / ตำแหน่ง) ของพนักงาน
            const matchedRules = matrixRows.filter((rule) => {
                if (rule.menu_id !== m.menu_id) return false;
                if (rule.org_id === null && rule.dept_id === null && rule.position_id === null) return true;

                return userPositions.some((up) => {
                    const orgMatch = rule.org_id === null || String(rule.org_id) === String(up.org_id);
                    const deptMatch = rule.dept_id === null || String(rule.dept_id) === String(up.dept_id);
                    const posMatch = rule.position_id === null || String(rule.position_id) === String(up.position_id);
                    return orgMatch && deptMatch && posMatch;
                });
            });

            if (matchedRules.length > 0) {
                const mergedPerm = matchedRules.reduce((acc, r) => ({
                    can_view: acc.can_view || r.can_view,
                    can_create: acc.can_create || r.can_create,
                    can_edit: acc.can_edit || r.can_edit,
                    can_delete: acc.can_delete || r.can_delete,
                    can_approve: acc.can_approve || r.can_approve
                }), { can_view: false, can_create: false, can_edit: false, can_delete: false, can_approve: false });

                if (mergedPerm.can_view) {
                    permissionsMap[m.route_path] = mergedPerm;
                    allowedMenus.push({ ...m, permissions: mergedPerm });
                }
            }
        }

        // 4. จัดกลุ่มเมนูตาม group_name
        const groupedMenus = allowedMenus.reduce((acc, row) => {
            const group = acc.find((g) => g.group_name === row.group_name);
            const item = {
                menu_id: row.menu_id,
                menu_name: row.menu_name,
                route_path: row.route_path,
                icon_name: row.icon_name,
                permissions: row.permissions
            };
            if (group) group.menus.push(item);
            else acc.push({ group_id: row.group_id, group_name: row.group_name, menus: [item] });
            return acc;
        }, []);

        res.json({ success: true, data: groupedMenus, permissionsMap });
    } catch (err) {
        console.error('Get My Menus Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 2. จัดการเมนูหลังบ้าน (ดู / เพิ่ม / แก้ไข / ลบ)
// ==========================================
app.get('/api/admin/menus', verifyAdminToken, async (req, res) => {
    try {
        const result = await pgPool.query(
            `SELECT * FROM admin_menus ORDER BY display_order ASC, menu_id ASC`
        );
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/admin/menus', verifyAdminToken, async (req, res) => {
    const { menu_name, route_path, icon_name, display_order } = req.body;
    if (!menu_name || !route_path) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อเมนูและ Route Path' });
    }
    try {
        const result = await pgPool.query(
            `INSERT INTO admin_menus (menu_name, route_path, icon_name, display_order)
             VALUES ($1, $2, $3, $4) RETURNING *`,
            [menu_name.trim(), route_path.trim(), icon_name || 'Circle', Number(display_order) || 0]
        );
        res.json({ success: true, message: 'เพิ่มเมนูสำเร็จ', data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/menus/:menuId', verifyAdminToken, async (req, res) => {
    const { menuId } = req.params;
    const { menu_name, route_path, icon_name, display_order, is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE admin_menus
             SET menu_name = $1, route_path = $2, icon_name = $3, display_order = $4, is_active = $5
             WHERE menu_id = $6 RETURNING *`,
            [menu_name.trim(), route_path.trim(), icon_name || 'Circle', Number(display_order) || 0, is_active !== false, menuId]
        );
        res.json({ success: true, message: 'แก้ไขเมนูสำเร็จ', data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.delete('/api/admin/menus/:menuId', verifyAdminToken, async (req, res) => {
    try {
        await pgPool.query('DELETE FROM admin_menus WHERE menu_id = $1', [req.params.menuId]);
        res.json({ success: true, message: 'ลบเมนูสำเร็จ' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 3. กำหนดสิทธิ์เมนูรายบุคคล (ดึงสิทธิ์ / บันทึกสิทธิ์)
// ==========================================
app.get('/api/admin/user-menus/:accountId', verifyAdminToken, async (req, res) => {
    try {
        const result = await pgPool.query(
            `SELECT menu_id FROM admin_user_menus WHERE account_id = $1`,
            [req.params.accountId]
        );
        res.json({ success: true, menu_ids: result.rows.map(r => r.menu_id) });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/user-menus/:accountId', verifyAdminToken, async (req, res) => {
    const { accountId } = req.params;
    const { menu_ids } = req.body; // Array เช่น [1, 2, 4]
    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM admin_user_menus WHERE account_id = $1', [accountId]);

        if (Array.isArray(menu_ids) && menu_ids.length > 0) {
            for (const menuId of menu_ids) {
                await client.query(
                    `INSERT INTO admin_user_menus (account_id, menu_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                    [accountId, menuId]
                );
            }
        }
        await client.query('COMMIT');
        res.json({ success: true, message: 'บันทึกสิทธิ์การใช้งานเมนูสำเร็จ!' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});
//---------------------------------------------------------
//เริม   ใช้ชั่วคราว สิบหาข้อมูล
//---------------------------------------------------------
// =========================================================================
// 🔍 1. API เอกซเรย์ข้อมูลบุคคลทุกตาราง (ค้นจากเลขบัตรประชาชน หรือ เบอร์โทร)
// =========================================================================
app.get('/api/admin/inspect-user', async (req, res) => {
    const rawQuery = (req.query.q || '').replace(/-/g, '').trim();
    if (!rawQuery) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุเลขบัตรประชาชนหรือเบอร์โทรศัพท์' });
    }

    try {
        // ค้นหาจากทั้ง user_profiles (citizen_id) และ user_accounts (username_phone)
        const matched = await pgPool.query(`
            SELECT DISTINCT p.profile_id, a.account_id
            FROM user_profiles p
            FULL OUTER JOIN user_accounts a ON p.profile_id = a.profile_id
            WHERE p.citizen_id = $1 OR a.username_phone = $1
        `, [rawQuery]);

        if (matched.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลจากเลขบัตรหรือเบอร์โทรนี้' });
        }

        const profileIds = [...new Set(matched.rows.map(r => r.profile_id).filter(Boolean))];
        const accountIds = [...new Set(matched.rows.map(r => r.account_id).filter(Boolean))];

        // ดึงข้อมูลจริงแบบ SELECT * เพื่อเห็นชื่อคอลัมน์ครบทุกตัว
        const profilesRes = profileIds.length > 0
            ? await pgPool.query(`SELECT * FROM user_profiles WHERE profile_id = ANY($1)`, [profileIds])
            : { rows: [] };

        const accountsRes = accountIds.length > 0
            ? await pgPool.query(`SELECT * FROM user_accounts WHERE account_id = ANY($1)`, [accountIds])
            : { rows: [] };

        // ซ่อน password_hash เพื่อความปลอดภัย
        const safeAccounts = accountsRes.rows.map(({ password_hash, ...rest }) => ({
            ...rest,
            password_hash: password_hash ? '*** (มีรหัสผ่านแล้ว) ***' : null
        }));

        const mediaRes = profileIds.length > 0
            ? await pgPool.query(`SELECT * FROM citizen_profiles_media WHERE profile_id = ANY($1) ORDER BY is_active DESC`, [profileIds])
            : { rows: [] };

        const positionsRes = accountIds.length > 0
            ? await pgPool.query(`
                SELECT up.*, sp.position_name, sp.position_level
                FROM user_positions up
                LEFT JOIN sys_positions sp ON up.position_id = sp.position_id
                WHERE up.account_id = ANY($1)
                ORDER BY up.start_date DESC NULLS LAST
            `, [accountIds])
            : { rows: [] };

        const villageIds = [...new Set(accountsRes.rows.map(a => a.village_id).filter(Boolean))];
        const villagesRes = (villageIds.length > 0 || accountIds.length > 0)
            ? await pgPool.query(`
                SELECT v.*, t.tambon_name_th, a.amphure_name_th, p.province_name_th
                FROM villages v
                LEFT JOIN sys_tambons t ON CAST(v.tambon_id AS TEXT) = CAST(t.tambon_id AS TEXT) OR CAST(v.tambon_id AS TEXT) = CAST(t.tambon_code AS TEXT)
                LEFT JOIN sys_amphures a ON CAST(t.amphure_id AS TEXT) = CAST(a.amphure_id AS TEXT)
                LEFT JOIN sys_provinces p ON CAST(a.province_id AS TEXT) = CAST(p.province_id AS TEXT)
                WHERE v.village_id = ANY($1) OR v.headman_account_id = ANY($2)
            `, [villageIds, accountIds])
            : { rows: [] };

        // วิเคราะห์จุดผิดปกติ / ข้อมูลซ้ำซ้อน / ข้อมูลไม่ครบ
        const warnings = [];
        if (profilesRes.rows.length > 1) warnings.push(`พบข้อมูลซ้ำในตาราง user_profiles จำนวน ${profilesRes.rows.length} แถว`);
        if (safeAccounts.length > 1) warnings.push(`พบข้อมูลซ้ำในตาราง user_accounts จำนวน ${safeAccounts.length} แถว`);
        if (profilesRes.rows[0] && !profilesRes.rows[0].gender) warnings.push('user_profiles.gender ยังเป็นค่าว่าง');
        if (profilesRes.rows[0] && !profilesRes.rows[0].house_no) warnings.push('user_profiles.house_no ยังเป็นค่าว่าง');
        if (safeAccounts[0] && !safeAccounts[0].village_id) warnings.push('user_accounts.village_id ยังไม่ได้ผูกหมู่บ้าน');
        if (mediaRes.rows.filter(m => m.is_active).length > 1) warnings.push('พบรูปโปรไฟล์ที่ is_active = true มากกว่า 1 รูป');

        res.json({
            success: true,
            summary: { profileIds, accountIds, warnings },
            tables: {
                user_profiles: profilesRes.rows,
                user_accounts: safeAccounts,
                citizen_profiles_media: mediaRes.rows,
                user_positions: positionsRes.rows,
                villages: villagesRes.rows
            }
        });
    } catch (err) {
        console.error('Inspect User Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// ✏️ 2. API แก้ไขข้อมูลพื้นฐานให้ครบ (user_profiles + user_accounts)
// =========================================================================
app.put('/api/admin/inspect-user/update', async (req, res) => {
    const { profile_id, account_id, first_name, last_name, nickname, gender, dob, house_no, role, is_active } = req.body;
    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        if (profile_id) {
            await client.query(`
                UPDATE user_profiles
                SET first_name = COALESCE($1, first_name),
                    last_name = COALESCE($2, last_name),
                    nickname = $3,
                    gender = $4,
                    dob = $5,
                    house_no = $6
                WHERE profile_id = $7
            `, [first_name, last_name, nickname || null, gender || null, dob || null, house_no || null, profile_id]);
        }

        if (account_id) {
            await client.query(`
                UPDATE user_accounts
                SET role = COALESCE($1, role),
                    is_active = COALESCE($2, is_active)
                WHERE account_id = $3
            `, [role, is_active, account_id]);
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'อัปเดตข้อมูลเรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Update Inspect User Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// 🗑️ 3. API ลบข้อมูลบุคคลนี้ให้สะอาดทุกตาราง (Purge Clean)
// =========================================================================
app.delete('/api/admin/inspect-user/purge', async (req, res) => {
    const { profileIds = [], accountIds = [] } = req.body;
    if (profileIds.length === 0 && accountIds.length === 0) {
        return res.status(400).json({ success: false, message: 'ไม่มีรหัสข้อมูลสำหรับลบ' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. ปลดชื่อออกจาก villages.headman_account_id ก่อน (ไม่ลบหมู่บ้าน)
        if (accountIds.length > 0) {
            await client.query(`UPDATE villages SET headman_account_id = NULL WHERE headman_account_id = ANY($1)`, [accountIds]);
            await client.query(`DELETE FROM user_positions WHERE account_id = ANY($1)`, [accountIds]);
            // ลบสิทธิ์เมนู (ถ้ามีตาราง admin_user_menus)
            await client.query(`SAVEPOINT sp_menus`);
            try {
                await client.query(`DELETE FROM admin_user_menus WHERE account_id = ANY($1)`, [accountIds]);
            } catch (_) {
                await client.query(`ROLLBACK TO SAVEPOINT sp_menus`);
            }
        }

        // 2. ลบรูปโปรไฟล์
        if (profileIds.length > 0) {
            await client.query(`DELETE FROM citizen_profiles_media WHERE profile_id = ANY($1)`, [profileIds]);
        }

        // 3. ลบบัญชีและโปรไฟล์หลัก
        if (accountIds.length > 0) {
            await client.query(`DELETE FROM user_accounts WHERE account_id = ANY($1)`, [accountIds]);
        }
        if (profileIds.length > 0) {
            await client.query(`DELETE FROM user_profiles WHERE profile_id = ANY($1)`, [profileIds]);
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'ลบข้อมูลทั้งหมดของบุคคลนี้ออกจากทุกตารางเรียบร้อยแล้ว (สะอาดไม่มีขยะค้าง)' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Purge User Error:', err);
        res.status(500).json({ success: false, message: 'ลบไม่สำเร็จ: ' + err.message });
    } finally {
        client.release();
    }
});


// =========================================================================
// 🧩 API จัดการกรุ๊ปเมนู & เมนูฝั่ง Frontend (สำหรับ Super Admin ใน emp.banrao.life)
// =========================================================================
/// 1. ดึงข้อมูลทั้งหมดจากฐานข้อมูลจริง (Apps + Groups + Menus + Orgs + Depts + Positions)
app.get('/api/admin/frontend-menus/overview', async (req, res) => {
    try {
        const [appsRes, groupsRes, menusRes, orgsRes, deptsRes, positionsRes] = await Promise.all([
            pgPool.query(`SELECT * FROM sys_apps WHERE is_active = true ORDER BY created_at ASC`),
            pgPool.query(`SELECT * FROM sys_menu_groups ORDER BY app_code ASC, display_order ASC NULLS LAST, group_id ASC`),
            pgPool.query(`
                SELECT m.*, g.group_name
                FROM sys_menus m
                LEFT JOIN sys_menu_groups g ON m.group_id = g.group_id
                ORDER BY m.app_code ASC, g.display_order ASC NULLS LAST, m.display_order ASC NULLS LAST, m.menu_id ASC
            `),
            pgPool.query(`SELECT org_id, org_name, app_code FROM sys_organizations WHERE is_active = true ORDER BY org_id ASC`),
            pgPool.query(`SELECT department_id, department_name, org_id FROM sys_departments WHERE is_active = true ORDER BY department_id ASC`),
            pgPool.query(`SELECT position_id, position_name, position_level, org_id, dept_id FROM sys_positions WHERE is_active = true ORDER BY position_id ASC`)
        ]);

        res.json({
            success: true,
            apps: appsRes.rows,
            groups: groupsRes.rows,
            menus: menusRes.rows,
            organizations: orgsRes.rows,
            departments: deptsRes.rows,
            positions: positionsRes.rows
        });
    } catch (err) {
        console.error('Master Menus Overview Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. เพิ่มกรุ๊ปเมนูใหม่ (ระบุ app_code ได้)
app.post('/api/admin/frontend-menu-groups', async (req, res) => {
    const { app_code, group_name, display_order } = req.body;
    if (!app_code || !group_name || !group_name.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุแอปพลิเคชันและชื่อกรุ๊ปเมนู' });
    }
    try {
        const result = await pgPool.query(
            `INSERT INTO sys_menu_groups (app_code, group_name, display_order, is_active)
             VALUES ($1, $2, $3, true) RETURNING *`,
            [app_code.trim().toUpperCase(), group_name.trim(), Number(display_order) || 1]
        );
        res.json({ success: true, message: 'เพิ่มกรุ๊ปเมนูเรียบร้อยแล้ว', data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});
// 3. แก้ไขกรุ๊ปเมนู
app.put('/api/admin/frontend-menu-groups/:id', async (req, res) => {
    const { app_code, group_name, display_order, is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE sys_menu_groups
             SET app_code = $1, group_name = $2, display_order = $3, is_active = $4
             WHERE group_id = $5 RETURNING *`,
            [app_code.trim().toUpperCase(), group_name.trim(), Number(display_order) || 1, is_active !== false, req.params.id]
        );
        res.json({ success: true, message: 'อัปเดตกรุ๊ปเมนูเรียบร้อยแล้ว', data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 4. เปิด-ปิดสถานะกรุ๊ปเมนู (Soft Delete — ไม่ลบข้อมูลจริง)
app.patch('/api/admin/frontend-menu-groups/:id/toggle', async (req, res) => {
    const { is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE sys_menu_groups SET is_active = $1 WHERE group_id = $2 RETURNING *`,
            [Boolean(is_active), req.params.id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// เพิ่มเมนูย่อยใหม่ (รองรับ visibility_rule และ required_committee_type)
app.post('/api/admin/frontend-menus', async (req, res) => {
    const {
        app_code, group_id, menu_name, route_path, icon_name,
        display_order, is_active, selected_roles,
        visibility_rule, required_committee_type
    } = req.body;

    if (!menu_name || !route_path) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อเมนูและเส้นทาง (Route Path)' });
    }

    try {
        const result = await pgPool.query(
            `INSERT INTO sys_menus (
                app_code, group_id, menu_name, route_path, path, icon_name,
                display_order, is_active, selected_roles, visibility_rule, required_committee_type
             )
             VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10)
             RETURNING *`,
            [
                (app_code || 'BANRAO_WEB').trim().toUpperCase(),
                group_id || null,
                menu_name.trim(),
                route_path.trim(),
                (icon_name || 'Activity').trim(),
                Number(display_order) || 1,
                is_active !== false,
                JSON.stringify(Array.isArray(selected_roles) ? selected_roles : []),
                (visibility_rule || 'MATRIX').trim().toUpperCase(),
                required_committee_type ? String(required_committee_type).trim().toUpperCase() : null
            ]
        );
        res.json({ success: true, message: 'เพิ่มเมนูเรียบร้อยแล้ว', data: result.rows[0] });
    } catch (err) {
        console.error('Create Frontend Menu Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// แก้ไขเมนูย่อย (รองรับ visibility_rule และ required_committee_type)
app.put('/api/admin/frontend-menus/:id', async (req, res) => {
    const {
        app_code, group_id, menu_name, route_path, icon_name,
        display_order, is_active, selected_roles,
        visibility_rule, required_committee_type
    } = req.body;

    try {
        const result = await pgPool.query(
            `UPDATE sys_menus
             SET app_code = $1,
                 group_id = $2,
                 menu_name = $3,
                 route_path = $4,
                 path = $4,
                 icon_name = $5,
                 display_order = $6,
                 is_active = $7,
                 selected_roles = $8,
                 visibility_rule = $9,
                 required_committee_type = $10
             WHERE menu_id = $11
             RETURNING *`,
            [
                (app_code || 'BANRAO_WEB').trim().toUpperCase(),
                group_id || null,
                menu_name.trim(),
                route_path.trim(),
                (icon_name || 'Activity').trim(),
                Number(display_order) || 1,
                is_active !== false,
                JSON.stringify(Array.isArray(selected_roles) ? selected_roles : []),
                (visibility_rule || 'MATRIX').trim().toUpperCase(),
                required_committee_type ? String(required_committee_type).trim().toUpperCase() : null,
                req.params.id
            ]
        );
        res.json({ success: true, message: 'อัปเดตเมนูเรียบร้อยแล้ว', data: result.rows[0] });
    } catch (err) {
        console.error('Update Frontend Menu Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// 7. เปิด-ปิดสถานะเมนูย่อย (Soft Delete — ไม่ลบข้อมูลจริง)
app.patch('/api/admin/frontend-menus/:id/toggle', async (req, res) => {
    const { is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE sys_menus SET is_active = $1 WHERE menu_id = $2 RETURNING *`,
            [Boolean(is_active), req.params.id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

//---------------------------------------------------------
//สิ้นสุดใช้ชั่วคราว 
//---------------------------------------------------------
//---------------------------------------------------------
//เริ่มต้น API  ปรับโครงสร้างระบบใหม่ให้มีแผนก 
//---------------------------------------------------------
// =========================================================================
// 🏢 เฟส 2: API จัดการโครงสร้างองค์กร 4 มิติ (Apps -> Orgs -> Depts -> Positions)
// =========================================================================
// 1. ดึงข้อมูลภาพรวมทั้งหมดในครั้งเดียว
app.get('/api/admin/org-structure/overview', async (req, res) => {
    try {
        const [appsRes, orgsRes, deptsRes, posRes] = await Promise.all([
            pgPool.query(`SELECT * FROM sys_apps ORDER BY created_at ASC`),
            pgPool.query(`
                SELECT o.*, a.app_name
                FROM sys_organizations o
                LEFT JOIN sys_apps a ON o.app_code = a.app_code
                ORDER BY o.org_id ASC
            `),
            pgPool.query(`
                SELECT d.*, o.org_name
                FROM sys_departments d
                LEFT JOIN sys_organizations o ON d.org_id = o.org_id
                ORDER BY d.org_id ASC NULLS LAST, d.department_id ASC
            `),
            pgPool.query(`
                SELECT p.*, o.org_name, d.department_name
                FROM sys_positions p
                LEFT JOIN sys_organizations o ON p.org_id = o.org_id
                LEFT JOIN sys_departments d ON p.dept_id = d.department_id
                ORDER BY p.org_id ASC NULLS LAST, p.dept_id ASC NULLS LAST, p.position_id ASC
            `)
        ]);

        res.json({
            success: true,
            apps: appsRes.rows,
            organizations: orgsRes.rows,
            departments: deptsRes.rows,
            positions: posRes.rows
        });
    } catch (err) {
        console.error('Org Structure Overview Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});
app.post('/api/admin/org-structure/orgs', async (req, res) => {
    const { org_name, org_type, app_code } = req.body;
    if (!org_name) return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อหน่วยงาน' });
    try {
        const result = await pgPool.query(
            `INSERT INTO sys_organizations (org_name, org_type, app_code, is_active) VALUES ($1, $2, $3, true) RETURNING *`,
            [org_name.trim(), org_type || 'GOVERNMENT', app_code || null]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/org-structure/orgs/:id', async (req, res) => {
    const { org_name, org_type, app_code, is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE sys_organizations SET org_name = $1, org_type = $2, app_code = $3, is_active = $4 WHERE org_id = $5 RETURNING *`,
            [org_name.trim(), org_type || 'GOVERNMENT', app_code || null, is_active !== false, req.params.id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- 3. จัดการหน่วยงานหลัก (sys_organizations) ---
app.post('/api/admin/org-structure/orgs', async (req, res) => {
    const { org_name, org_type } = req.body;
    if (!org_name) return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อหน่วยงาน' });
    try {
        const result = await pgPool.query(
            `INSERT INTO sys_organizations (org_name, org_type, is_active) VALUES ($1, $2, true) RETURNING *`,
            [org_name.trim(), org_type || 'GOVERNMENT']
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/org-structure/orgs/:id', async (req, res) => {
    const { org_name, org_type, is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE sys_organizations SET org_name = $1, org_type = $2, is_active = $3 WHERE org_id = $4 RETURNING *`,
            [org_name.trim(), org_type || 'GOVERNMENT', is_active !== false, req.params.id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- 4. จัดการแผนก (sys_departments) ---
app.post('/api/admin/org-structure/depts', async (req, res) => {
    const { org_id, department_name, department_type } = req.body;
    if (!department_name) return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อแผนก' });
    try {
        const result = await pgPool.query(
            `INSERT INTO sys_departments (org_id, department_name, department_type, is_active)
             VALUES ($1, $2, $3, true) RETURNING *`,
            [org_id ? Number(org_id) : null, department_name.trim(), department_type || 'GENERAL']
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/org-structure/depts/:id', async (req, res) => {
    const { org_id, department_name, department_type, is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE sys_departments
             SET org_id = $1, department_name = $2, department_type = $3, is_active = $4
             WHERE department_id = $5 RETURNING *`,
            [org_id ? Number(org_id) : null, department_name.trim(), department_type || 'GENERAL', is_active !== false, req.params.id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- 5. จัดการตำแหน่ง (sys_positions) ---
app.post('/api/admin/org-structure/positions', async (req, res) => {
    const { org_id, dept_id, position_name, position_level } = req.body;
    if (!position_name) return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อตำแหน่ง' });
    try {
        const result = await pgPool.query(
            `INSERT INTO sys_positions (org_id, dept_id, position_name, position_level, is_active)
             VALUES ($1, $2, $3, $4, true) RETURNING *`,
            [org_id ? Number(org_id) : null, dept_id ? Number(dept_id) : null, position_name.trim(), position_level || 'VILLAGE']
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/org-structure/positions/:id', async (req, res) => {
    const { org_id, dept_id, position_name, position_level, is_active } = req.body;
    try {
        const result = await pgPool.query(
            `UPDATE sys_positions
             SET org_id = $1, dept_id = $2, position_name = $3, position_level = $4, is_active = $5
             WHERE position_id = $6 RETURNING *`,
            [org_id ? Number(org_id) : null, dept_id ? Number(dept_id) : null, position_name.trim(), position_level || 'VILLAGE', is_active !== false, req.params.id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// =========================================================================
// 🗺️ API แก้ไขชื่อ จังหวัด / อำเภอ / ตำบล (สำหรับแก้คำผิดจากหลังบ้าน)
// =========================================================================

// 1. แก้ไขชื่อจังหวัด
app.put('/api/admin/sys-provinces/:code', async (req, res) => {
    const { name_th } = req.body;
    if (!name_th || !name_th.trim()) return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อจังหวัด' });
    try {
        const result = await pgPool.query(
            `UPDATE sys_provinces SET province_name_th = $1 WHERE province_code = $2 RETURNING province_code, province_name_th`,
            [name_th.trim(), req.params.code]
        );
        if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'ไม่พบจังหวัดนี้' });
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. แก้ไขชื่ออำเภอ
app.put('/api/admin/sys-amphures/:code', async (req, res) => {
    const { name_th } = req.body;
    if (!name_th || !name_th.trim()) return res.status(400).json({ success: false, message: 'กรุณาระบุชื่ออำเภอ' });
    try {
        const result = await pgPool.query(
            `UPDATE sys_amphures SET amphure_name_th = $1 WHERE amphure_code = $2 RETURNING amphure_code, amphure_name_th`,
            [name_th.trim(), req.params.code]
        );
        if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'ไม่พบอำเภอนี้' });
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. แก้ไขชื่อตำบล
app.put('/api/admin/sys-tambons/:id', async (req, res) => {
    const { name_th } = req.body;
    if (!name_th || !name_th.trim()) return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อตำบล' });
    try {
        const result = await pgPool.query(
            `UPDATE sys_tambons SET tambon_name_th = $1 WHERE tambon_id = $2 RETURNING tambon_id, tambon_name_th`,
            [name_th.trim(), req.params.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'ไม่พบตำบลนี้' });
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});



// =========================================================================
// 🛡️ เฟส 3 (ขั้นที่ 2): API กำหนดสิทธิ์แบบ Matrix (sys_menu_permissions)
// =========================================================================

// 1. ดึงรายการเมนูของ App ที่เลือก พร้อมสิทธิ์ Matrix ปัจจุบันของ (App + Org + Dept + Position)
app.get('/api/admin/permission-matrix', async (req, res) => {
    const appCode = (req.query.app_code || 'BANRAO_WEB').trim().toUpperCase();
    const orgId = req.query.org_id ? Number(req.query.org_id) : null;
    const deptId = req.query.dept_id ? Number(req.query.dept_id) : null;
    const posId = req.query.position_id ? Number(req.query.position_id) : null;

    try {
        const result = await pgPool.query(`
            SELECT 
                m.menu_id,
                m.menu_name,
                COALESCE(m.route_path, m.path) AS route_path,
                m.is_active AS menu_active,
                mg.group_id,
                mg.group_name,
                COALESCE(p.can_view, false) AS can_view,
                COALESCE(p.can_create, false) AS can_create,
                COALESCE(p.can_edit, false) AS can_edit,
                COALESCE(p.can_delete, false) AS can_delete,
                COALESCE(p.can_approve, false) AS can_approve
            FROM sys_menus m
            LEFT JOIN sys_menu_groups mg ON m.group_id = mg.group_id
            LEFT JOIN sys_menu_permissions p 
                ON p.menu_id = m.menu_id
                AND p.app_code = $1
                AND p.org_id IS NOT DISTINCT FROM $2
                AND p.dept_id IS NOT DISTINCT FROM $3
                AND p.position_id IS NOT DISTINCT FROM $4
                AND p.is_active = true
            WHERE (m.app_code = $1 OR ($1 = 'BANRAO_WEB' AND m.app_code IS NULL))
            ORDER BY mg.display_order ASC NULLS LAST, m.display_order ASC NULLS LAST, m.menu_id ASC
        `, [appCode, orgId, deptId, posId]);

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Permission Matrix Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});
// =========================================================================
// 🛡️ เฟส 3 (ขั้นที่ 2): API กำหนดสิทธิ์แบบ Matrix (รองรับทั้ง Tier ประชาชน/ธุรกิจ และ Org->Dept->Pos)
// =========================================================================

// 0. ดึงรายการระดับผู้ใช้งาน / แพ็กเกจ (Tiers)
app.get('/api/admin/user-tiers', async (req, res) => {
    try {
        const result = await pgPool.query(
            `SELECT * FROM sys_user_tiers WHERE is_active = true ORDER BY display_order ASC, tier_code ASC`
        );
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 1. ดึงรายการเมนูของ App พร้อมสิทธิ์ Matrix (รองรับ tier_code + org/dept/pos)
app.get('/api/admin/permission-matrix', async (req, res) => {
    const appCode = (req.query.app_code || 'BANRAO_WEB').trim().toUpperCase();
    const orgId = req.query.org_id ? Number(req.query.org_id) : null;
    const deptId = req.query.dept_id ? Number(req.query.dept_id) : null;
    const posId = req.query.position_id ? Number(req.query.position_id) : null;
    const tierCode = req.query.tier_code ? req.query.tier_code.trim().toUpperCase() : null;

    try {
        const result = await pgPool.query(`
            SELECT 
                m.menu_id,
                m.menu_name,
                COALESCE(m.route_path, m.path) AS route_path,
                m.is_active AS menu_active,
                mg.group_id,
                COALESCE(mg.group_name, 'เมนูทั่วไป') AS group_name,
                COALESCE(p.can_view, false) AS can_view,
                COALESCE(p.can_create, false) AS can_create,
                COALESCE(p.can_edit, false) AS can_edit,
                COALESCE(p.can_delete, false) AS can_delete,
                COALESCE(p.can_approve, false) AS can_approve
            FROM sys_menus m
            LEFT JOIN sys_menu_groups mg ON m.group_id = mg.group_id
            LEFT JOIN sys_menu_permissions p 
                ON p.menu_id = m.menu_id
                AND p.app_code = $1
                AND p.org_id IS NOT DISTINCT FROM $2
                AND p.dept_id IS NOT DISTINCT FROM $3
                AND p.position_id IS NOT DISTINCT FROM $4
                AND p.tier_code IS NOT DISTINCT FROM $5
                AND p.is_active = true
            WHERE (m.app_code = $1 OR ($1 = 'BANRAO_WEB' AND m.app_code IS NULL))
            ORDER BY mg.display_order ASC NULLS LAST, m.display_order ASC NULLS LAST, m.menu_id ASC
        `, [appCode, orgId, deptId, posId, tierCode]);

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Permission Matrix Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. บันทึกสิทธิ์ Matrix แบบยกชุด
app.post('/api/admin/permission-matrix/save', async (req, res) => {
    const { app_code, org_id, dept_id, position_id, tier_code, permissions } = req.body;
    const appCode = (app_code || 'BANRAO_WEB').trim().toUpperCase();
    const orgId = org_id ? Number(org_id) : null;
    const deptId = dept_id ? Number(dept_id) : null;
    const posId = position_id ? Number(position_id) : null;
    const tierCode = tier_code ? tier_code.trim().toUpperCase() : null;

    if (!Array.isArray(permissions)) {
        return res.status(400).json({ success: false, message: 'รูปแบบข้อมูลสิทธิ์ไม่ถูกต้อง' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        await client.query(`
            DELETE FROM sys_menu_permissions
            WHERE app_code = $1
              AND org_id IS NOT DISTINCT FROM $2
              AND dept_id IS NOT DISTINCT FROM $3
              AND position_id IS NOT DISTINCT FROM $4
              AND tier_code IS NOT DISTINCT FROM $5
        `, [appCode, orgId, deptId, posId, tierCode]);

        let savedCount = 0;
        for (const item of permissions) {
            const hasAny = item.can_view || item.can_create || item.can_edit || item.can_delete || item.can_approve;
            if (!hasAny) continue;

            await client.query(`
                INSERT INTO sys_menu_permissions (
                    app_code, menu_id, org_id, dept_id, position_id, tier_code,
                    can_view, can_create, can_edit, can_delete, can_approve, is_active
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true)
            `, [
                appCode,
                Number(item.menu_id),
                orgId,
                deptId,
                posId,
                tierCode,
                Boolean(item.can_view),
                Boolean(item.can_create),
                Boolean(item.can_edit),
                Boolean(item.can_delete),
                Boolean(item.can_approve)
            ]);
            savedCount++;
        }

        await client.query('COMMIT');
        res.json({ success: true, message: `บันทึกสิทธิ์เรียบร้อยแล้ว (${savedCount} เมนู)` });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Save Permission Matrix Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});
//   สิ้นสุด
//--------------------------------------------------------


// =========================================================================
// 🏢 ระบบจัดการบุคลากร 7 ระดับ (HR Staff & Assignment Management API)
// =========================================================================

// ฟังก์ชันช่วยตรวจสอบรหัส PIN อนุมัติ (เช็ก PIN ส่วนตัวก่อน ถ้าไม่มีใช้รหัสกลาง 123456)
async function verifyApprovalPin(client, approverAccountId, inputPin) {
    if (!inputPin) return false;
    const pinStr = String(inputPin).trim();

    if (approverAccountId) {
        const personalRes = await client.query(
            `SELECT pin_code FROM sys_approval_pins WHERE account_id = $1 AND is_active = true LIMIT 1`,
            [approverAccountId]
        );
        if (personalRes.rows.length > 0) {
            return personalRes.rows[0].pin_code === pinStr;
        }
    }

    const globalRes = await client.query(
        `SELECT pin_code FROM sys_approval_pins WHERE scope_level = 'DEFAULT_GLOBAL' AND is_active = true LIMIT 1`
    );
    const defaultPin = globalRes.rows[0]?.pin_code || '123456';
    return pinStr === defaultPin;
}


// ฟังก์ชันช่วย Sync ตำแหน่งที่อนุมัติแล้วลงตาราง user_positions (เพื่อให้หน้าบ้านแสดงตำแหน่ง + หลังบ้าน Login ได้)
async function syncPositionToUserPositions(client, empId, positionId) {
    // หา account_id จาก hr_employees (ถ้ายังไม่มี ให้หาจากเบอร์โทรใน user_accounts)
    let empRes = await client.query(`SELECT account_id, phone FROM hr_employees WHERE emp_id = $1`, [empId]);
    if (empRes.rows.length === 0) return;

    let accountId = empRes.rows[0].account_id;
    const phone = empRes.rows[0].phone;

    if (!accountId && phone) {
        const cleanPhone = String(phone).replace(/\D/g, '');
        const uaRes = await client.query(`
            SELECT account_id, profile_id FROM user_accounts
            WHERE REGEXP_REPLACE(COALESCE(username_phone, ''), '[^0-9]', '', 'g') = $1
            LIMIT 1
        `, [cleanPhone]);
        if (uaRes.rows.length > 0) {
            accountId = uaRes.rows[0].account_id;
            await client.query(
                `UPDATE hr_employees SET account_id = $1, profile_id = COALESCE(profile_id, $2) WHERE emp_id = $3`,
                [accountId, uaRes.rows[0].profile_id, empId]
            );
        }
    }

    if (!accountId) return;

    // ปิดตำแหน่งเก่าทั้งหมดของบัญชีนี้ใน user_positions
    await client.query(`UPDATE user_positions SET is_active = false WHERE account_id = $1`, [accountId]);

    // ถ้ามี positionId ใหม่ ให้เปิดใช้งานใน user_positions
    if (positionId) {
        const existPos = await client.query(
            `SELECT 1 FROM user_positions WHERE account_id = $1 AND position_id = $2 LIMIT 1`,
            [accountId, Number(positionId)]
        );
        if (existPos.rows.length > 0) {
            await client.query(
                `UPDATE user_positions SET is_active = true WHERE account_id = $1 AND position_id = $2`,
                [accountId, Number(positionId)]
            );
        } else {
            await client.query(
                `INSERT INTO user_positions (account_id, position_id, is_active) VALUES ($1, $2, true)`,
                [accountId, Number(positionId)]
            );
        }
    }
}

// 1. ดึงข้อมูล Dropdown 4 ชั้น (หน่วยงาน -> แผนก -> ตำแหน่ง)
app.get('/api/hr/orgs', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT org_id, org_code, org_name
            FROM sys_organizations
            WHERE COALESCE(is_active, true) = true
            ORDER BY org_id ASC
        `);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/hr/departments/:orgId', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT department_id, dept_code, department_name, org_id
            FROM sys_departments
            WHERE org_id = $1 AND COALESCE(is_active, true) = true
            ORDER BY department_id ASC
        `, [req.params.orgId]);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/hr/positions/:deptId', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT position_id, pos_code, position_name, dept_id AS department_id
            FROM sys_positions
            WHERE dept_id = $1 AND COALESCE(is_active, true) = true
            ORDER BY position_id ASC
        `, [req.params.deptId]);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});
// 2. ค้นหาข้อมูลจากเลขบัตรประชาชน 13 หลัก (พร้อมรูปโปรไฟล์ + ข้อมูลส่วนตัว + ประวัติตำแหน่งทั้งหมด)
app.get('/api/hr/lookup-national-id/:nationalId', async (req, res) => {
    const cleanId = String(req.params.nationalId || '').replace(/\D/g, '');
    if (cleanId.length !== 13) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกเลขบัตรประชาชนให้ครบ 13 หลัก' });
    }

    try {
        let source = 'NOT_FOUND';
        let baseData = null;
        let empId = null;
        let profileId = null;
        let accountId = null;

        // 2.1 เช็กใน hr_employees ก่อน
        const empRes = await pgPool.query(`
            SELECT e.*,
                   a.assignment_id AS current_assignment_id,
                   a.org_id, a.department_id, a.position_id, a.scope_level, a.area_code, a.area_name, a.status,
                   o.org_name, d.department_name, pos.position_name
            FROM hr_employees e
            LEFT JOIN hr_assignments a ON e.emp_id = a.emp_id AND a.is_current = true AND a.is_active = true
            LEFT JOIN sys_organizations o ON a.org_id = o.org_id
            LEFT JOIN sys_departments d ON a.department_id = d.department_id
            LEFT JOIN sys_positions pos ON a.position_id = pos.position_id
            WHERE REGEXP_REPLACE(COALESCE(e.national_id, ''), '[^0-9]', '', 'g') = $1
            LIMIT 1
        `, [cleanId]);

        if (empRes.rows.length > 0) {
            source = 'HR_EMPLOYEE';
            baseData = empRes.rows[0];
            empId = baseData.emp_id;
            profileId = baseData.profile_id;
            accountId = baseData.account_id;
        }

        // 2.2 ดึงข้อมูลเต็มจาก user_profiles (รูปโปรไฟล์, วันเกิด, เพศ, การศึกษา ฯลฯ)
        let profileRow = null;
        if (profileId) {
            const pRes = await pgPool.query(`
                SELECT p.*, ua.account_id, ua.username_phone AS account_phone, to_jsonb(ua) AS ua_json
                FROM user_profiles p
                LEFT JOIN user_accounts ua ON p.profile_id = ua.profile_id
                WHERE p.profile_id = $1 LIMIT 1
            `, [profileId]).catch(() => ({ rows: [] }));
            profileRow = pRes.rows[0] || null;
        }

        if (!profileRow) {
            const profileCols = ['national_id', 'id_card', 'id_card_number', 'citizen_id'];
            for (const col of profileCols) {
                const pRes = await pgPool.query(`
                    SELECT p.*, ua.account_id, ua.username_phone AS account_phone, to_jsonb(ua) AS ua_json
                    FROM user_profiles p
                    LEFT JOIN user_accounts ua ON p.profile_id = ua.profile_id
                    WHERE REGEXP_REPLACE(COALESCE(p.${col}::text, ''), '[^0-9]', '', 'g') = $1
                    LIMIT 1
                `, [cleanId]).catch(() => ({ rows: [] }));
                if (pRes.rows.length > 0) {
                    profileRow = pRes.rows[0];
                    break;
                }
            }
        }

        // ถ้ายังไม่เจอใน hr_employees แต่เจอใน user_profiles
        if (!baseData && profileRow) {
            source = 'CITIZEN_PROFILE';
            baseData = {
                profile_id: profileRow.profile_id,
                account_id: profileRow.account_id,
                first_name: profileRow.first_name,
                last_name: profileRow.last_name,
                nickname: profileRow.nickname,
                phone: profileRow.account_phone || profileRow.phone || ''
            };
        }

        // 2.3 เช็กสำรองใน household_members กรณีไม่เจอทั้ง 2 ตารางบน
        if (!baseData) {
            const hmCols = ['national_id', 'id_card', 'id_card_number', 'citizen_id'];
            for (const col of hmCols) {
                const hmRes = await pgPool.query(`
                    SELECT * FROM household_members
                    WHERE REGEXP_REPLACE(COALESCE(${col}::text, ''), '[^0-9]', '', 'g') = $1
                    LIMIT 1
                `, [cleanId]).catch(() => ({ rows: [] }));
                if (hmRes.rows.length > 0) {
                    source = 'CITIZEN_PROFILE';
                    const hm = hmRes.rows[0];
                    baseData = {
                        first_name: hm.first_name,
                        last_name: hm.last_name,
                        nickname: hm.nickname,
                        phone: hm.phone || ''
                    };
                    profileRow = hm;
                    break;
                }
            }
        }

        if (!baseData) {
            return res.json({ success: true, source: 'NOT_FOUND', data: null });
        }

        // 2.4 ดึงประวัติตำแหน่งงานทั้งหมด (ล่าสุด -> ที่ผ่านมา)
        let assignmentHistory = [];
        if (empId) {
            const histRes = await pgPool.query(`
                SELECT a.assignment_id, a.scope_level, a.area_code, a.area_name,
                       a.status, a.is_current, a.start_date, a.end_date, a.created_at, a.note,
                       o.org_code, o.org_name,
                       d.dept_code, d.department_name,
                       pos.pos_code, pos.position_name
                FROM hr_assignments a
                LEFT JOIN sys_organizations o ON a.org_id = o.org_id
                LEFT JOIN sys_departments d ON a.department_id = d.department_id
                LEFT JOIN sys_positions pos ON a.position_id = pos.position_id
                WHERE a.emp_id = $1 AND COALESCE(a.is_active, true) = true
                ORDER BY a.is_current DESC, COALESCE(a.start_date, a.created_at) DESC, a.assignment_id DESC
            `, [empId]).catch(() => ({ rows: [] }));
            assignmentHistory = histRes.rows;
        }

            // ฟังก์ชันช่วยหา URL รูปโปรไฟล์จากทุกชื่อคอลัมน์ที่เป็นไปได้
        const findAvatar = (obj) => {
            if (!obj || typeof obj !== 'object') return null;
            const preferred = [
                'profile_image_url', 'avatar_url', 'profile_image', 'profile_pic',
                'profile_picture', 'photo_url', 'image_url', 'picture_url', 'avatar', 'img_url'
            ];
            for (const key of preferred) {
                if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
            }
            for (const [k, v] of Object.entries(obj)) {
                if (/(avatar|image|photo|pic|img)/i.test(k) && typeof v === 'string' && v.trim()) {
                    return v.trim();
                }
            }
            return null;
        };

        const rawAvatar = findAvatar(profileRow) || findAvatar(profileRow?.ua_json);

        // รวมข้อมูลโปรไฟล์เต็ม
        const profileDetails = {
            avatar_url: rawAvatar,
            birth_date: profileRow?.birth_date || profileRow?.date_of_birth || profileRow?.dob || null,
            gender: profileRow?.gender || profileRow?.sex || null,
            education: profileRow?.education || profileRow?.education_level || null,
            phone: baseData.phone || profileRow?.account_phone || profileRow?.phone || null
        };

        res.json({
            success: true,
            source,
            data: {
                ...baseData,
                profile_details: profileDetails,
                assignment_history: assignmentHistory
            }
        });
    } catch (err) {
        console.error('Lookup National ID Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// 3. ดึงรายชื่อบุคลากรและการดำรงตำแหน่ง (กรองได้ตาม ระดับ 7 ระดับ / หน่วยงาน / แผนก / ตำแหน่ง / คำค้นหา)
app.get('/api/hr/assignments', async (req, res) => {
    const { scope_level, org_id, department_id, position_id, status, search } = req.query;

    try {
        const conditions = ['a.is_active = true', 'e.is_active = true'];
        const params = [];

        if (scope_level && scope_level !== 'ALL') {
            params.push(scope_level);
            conditions.push(`a.scope_level = $${params.length}`);
        }
        if (org_id) {
            params.push(Number(org_id));
            conditions.push(`a.org_id = $${params.length}`);
        }
        if (department_id) {
            params.push(Number(department_id));
            conditions.push(`a.department_id = $${params.length}`);
        }
        if (position_id) {
            params.push(Number(position_id));
            conditions.push(`a.position_id = $${params.length}`);
        }
        if (status && status !== 'ALL') {
            params.push(status);
            conditions.push(`a.status = $${params.length}`);
        }
        if (search && search.trim()) {
            params.push(`%${search.trim()}%`);
            conditions.push(`(
                e.emp_code ILIKE $${params.length} OR
                e.national_id ILIKE $${params.length} OR
                e.first_name ILIKE $${params.length} OR
                e.last_name ILIKE $${params.length} OR
                e.phone ILIKE $${params.length} OR
                a.area_name ILIKE $${params.length}
            )`);
        }

        const result = await pgPool.query(`
            SELECT
                a.*,
                e.emp_code, e.national_id, e.first_name, e.last_name, e.nickname, e.phone, e.email,
                o.org_code, o.org_name,
                d.dept_code, d.department_name,
                pos.pos_code, pos.position_name
            FROM hr_assignments a
            JOIN hr_employees e ON a.emp_id = e.emp_id
            JOIN sys_organizations o ON a.org_id = o.org_id
            JOIN sys_departments d ON a.department_id = d.department_id
            JOIN sys_positions pos ON a.position_id = pos.position_id
            WHERE ${conditions.join(' AND ')}
            ORDER BY
                CASE a.status WHEN 'PENDING' THEN 1 WHEN 'ACTIVE' THEN 2 ELSE 3 END,
                a.created_at DESC
        `, params);

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get HR Assignments Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// ฟังก์ชันช่วย Sync ชื่อ-นามสกุล-ชื่อเล่น กลับไปอัปเดตที่ต้นทาง (user_profiles และ household_members)
async function syncCitizenName({ profile_id, national_id, first_name, last_name, nickname, phone }) {
    const cleanId = String(national_id || '').replace(/\D/g, '');
    const idCols = ['national_id', 'id_card', 'id_card_number', 'citizen_id'];

    // 1. อัปเดตตาราง user_profiles
    if (profile_id) {
        await pgPool.query(`
            UPDATE user_profiles
            SET first_name = $1, last_name = $2, nickname = $3, updated_at = CURRENT_TIMESTAMP
            WHERE profile_id = $4
        `, [first_name, last_name, nickname || null, profile_id]).catch(() => {});
    } else if (cleanId.length === 13) {
        for (const col of idCols) {
            await pgPool.query(`
                UPDATE user_profiles
                SET first_name = $1, last_name = $2, nickname = $3, updated_at = CURRENT_TIMESTAMP
                WHERE REGEXP_REPLACE(COALESCE(${col}::text, ''), '[^0-9]', '', 'g') = $4
            `, [first_name, last_name, nickname || null, cleanId]).catch(() => {});
        }
    }

    // 2. อัปเดตตาราง household_members (หน้า manage-population)
    if (cleanId.length === 13) {
        for (const col of idCols) {
            await pgPool.query(`
                UPDATE household_members
                SET first_name = $1, last_name = $2, nickname = $3, phone = COALESCE($4, phone)
                WHERE REGEXP_REPLACE(COALESCE(${col}::text, ''), '[^0-9]', '', 'g') = $5
            `, [first_name, last_name, nickname || null, phone || null, cleanId]).catch(() => {});
        }
    }
}

// 4. เพิ่มบุคลากรใหม่ / บรรจุเข้าตำแหน่ง (สร้าง emp_code อัตโนมัติ และไม่ให้เลขบัตรซ้ำ)
app.post('/api/hr/assignments', async (req, res) => {
    const {
        national_id, first_name, last_name, nickname, phone, email,
        profile_id, account_id,
        org_id, department_id, position_id,
        scope_level, area_code, area_name, note
    } = req.body;

    const cleanId = String(national_id || '').replace(/\D/g, '');
    if (cleanId.length !== 13 || !first_name || !last_name || !org_id || !department_id || !position_id || !scope_level) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกข้อมูลสำคัญให้ครบถ้วน (เลขบัตร 13 หลัก, ชื่อ-นามสกุล, หน่วยงาน, แผนก, ตำแหน่ง, ระดับ)' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 4.1 ตรวจสอบว่ามีเลขบัตรนี้ใน hr_employees แล้วหรือยัง
        let empId;
        let empCode;
        const existEmp = await client.query(
            `SELECT emp_id, emp_code FROM hr_employees WHERE national_id = $1`,
            [cleanId]
        );

        if (existEmp.rows.length > 0) {
            empId = existEmp.rows[0].emp_id;
            empCode = existEmp.rows[0].emp_code;
            // อัปเดตข้อมูลติดต่อล่าสุด
            await client.query(`
                UPDATE hr_employees
                SET first_name = $1, last_name = $2, nickname = $3, phone = $4, email = $5, is_active = true, updated_at = CURRENT_TIMESTAMP
                WHERE emp_id = $6
            `, [first_name.trim(), last_name.trim(), nickname || null, phone || null, email || null, empId]);
        } else {
            // สร้างรหัสพนักงานอัตโนมัติรูปแบบ EMP-2569-00001
            const seqRes = await client.query(`SELECT nextval('hr_emp_code_seq') AS seq`);
            const yearBE = new Date().getFullYear() + 543;
            empCode = `EMP-${yearBE}-${String(seqRes.rows[0].seq).padStart(5, '0')}`;

            const newEmp = await client.query(`
                INSERT INTO hr_employees (emp_code, national_id, profile_id, account_id, first_name, last_name, nickname, phone, email, is_active)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
                RETURNING emp_id
            `, [empCode, cleanId, profile_id || null, account_id || null, first_name.trim(), last_name.trim(), nickname || null, phone || null, email || null]);

            empId = newEmp.rows[0].emp_id;
        }

        // 4.2 บันทึกคำขอบรรจุ/แต่งตั้ง (สถานะเริ่มต้น = PENDING รออนุมัติด้วย PIN)
        const assignRes = await client.query(`
            INSERT INTO hr_assignments (
                emp_id, org_id, department_id, position_id,
                scope_level, area_code, area_name, status, is_current, note, is_active
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', false, $8, true)
            RETURNING *
        `, [
            empId, Number(org_id), Number(department_id), Number(position_id),
            scope_level, area_code || 'TH', area_name || 'ส่วนกลาง', note || null
        ]);

        await client.query('COMMIT');

        // Sync ชื่อกลับต้นทางหลัง COMMIT สำเร็จ
        await syncCitizenName({
            profile_id, national_id: cleanId,
            first_name: first_name.trim(), last_name: last_name.trim(), nickname, phone
        });

        res.json({
            success: true,
            message: `บันทึกข้อมูลสำเร็จ (รหัสบุคลากร: ${empCode}) สถานะ: รออนุมัติ`,
            data: { ...assignRes.rows[0], emp_code: empCode }
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Create HR Assignment Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 5. แก้ไขข้อมูลบุคลากร / ข้อมูลตำแหน่ง
app.put('/api/hr/assignments/:assignmentId', async (req, res) => {
    const { assignmentId } = req.params;
    const { first_name, last_name, nickname, phone, email, scope_level, area_code, area_name, note } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const assignRes = await client.query(`
            SELECT a.emp_id, e.profile_id, e.national_id
            FROM hr_assignments a
            JOIN hr_employees e ON a.emp_id = e.emp_id
            WHERE a.assignment_id = $1
        `, [assignmentId]);

        if (assignRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบรายการนี้' });
        }

        const { emp_id: empId, profile_id: profileId, national_id: nationalId } = assignRes.rows[0];

        await client.query(`
            UPDATE hr_employees
            SET first_name = $1, last_name = $2, nickname = $3, phone = $4, email = $5, updated_at = CURRENT_TIMESTAMP
            WHERE emp_id = $6
        `, [first_name.trim(), last_name.trim(), nickname || null, phone || null, email || null, empId]);

        await client.query(`
            UPDATE hr_assignments
            SET scope_level = $1, area_code = $2, area_name = $3, note = $4, updated_at = CURRENT_TIMESTAMP
            WHERE assignment_id = $5
        `, [scope_level, area_code || 'TH', area_name || 'ส่วนกลาง', note || null, assignmentId]);

        await client.query('COMMIT');

        // Sync ชื่อกลับต้นทางหลัง COMMIT สำเร็จ
        await syncCitizenName({
            profile_id: profileId,
            national_id: nationalId,
            first_name: first_name.trim(),
            last_name: last_name.trim(),
            nickname,
            phone
        });

        res.json({ success: true, message: 'แก้ไขข้อมูลเรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});




// 6. อนุมัติการแต่งตั้ง / ย้าย / ปรับตำแหน่ง (ต้องยืนยันรหัส PIN 123456)
app.post('/api/hr/assignments/:assignmentId/approve', async (req, res) => {
    const { assignmentId } = req.params;
    const { pin_code, approver_id } = req.body;

    const client = await pgPool.connect();
    try {
        const isPinValid = await verifyApprovalPin(client, approver_id, pin_code);
        if (!isPinValid) {
            return res.status(403).json({ success: false, message: 'รหัส PIN อนุมัติไม่ถูกต้อง' });
        }

        await client.query('BEGIN');

        const targetRes = await client.query(`SELECT emp_id , position_id FROM hr_assignments WHERE assignment_id = $1`, [assignmentId]);
        if (targetRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบรายการที่ต้องการอนุมัติ' });
        }
        const empId = targetRes.rows[0].emp_id;

        // ปรับตำแหน่งปัจจุบันเดิม (ถ้ามี) เป็น TRANSFERRED (ย้าย/ปรับตำแหน่งแล้ว)
        await client.query(`
            UPDATE hr_assignments
            SET is_current = false, status = 'TRANSFERRED', end_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
            WHERE emp_id = $1 AND is_current = true AND assignment_id != $2
        `, [empId, assignmentId]);

        // อนุมัติรายการนี้ให้เป็นตำแหน่งปัจจุบัน (ACTIVE)
        await client.query(`
            UPDATE hr_assignments
            SET status = 'ACTIVE', is_current = true, approved_by = $1, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE assignment_id = $2
        `, [approver_id || null, assignmentId]);
        await syncPositionToUserPositions(client, empId, targetRes.rows[0].position_id);
        await client.query('COMMIT');
        res.json({ success: true, message: 'อนุมัติตำแหน่งปัจจุบันเรียบร้อยแล้ว!' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 7. ย้าย / ปรับตำแหน่ง (สร้างรายการใหม่ + สามารถอนุมัติทันทีด้วย PIN หรือส่งรออนุมัติก็ได้)
app.post('/api/hr/assignments/:empId/transfer', async (req, res) => {
    const { empId } = req.params;
    const { org_id, department_id, position_id, scope_level, area_code, area_name, note, pin_code, approver_id } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        let status = 'PENDING';
        let isCurrent = false;

        // ถ้าระบุรหัส PIN มาด้วย ให้ตรวจสอบและอนุมัติย้ายทันที
        if (pin_code) {
            const isPinValid = await verifyApprovalPin(client, approver_id, pin_code);
            if (!isPinValid) {
                await client.query('ROLLBACK');
                return res.status(403).json({ success: false, message: 'รหัส PIN อนุมัติไม่ถูกต้อง' });
            }
            status = 'ACTIVE';
            isCurrent = true;

            await client.query(`
                UPDATE hr_assignments
                SET is_current = false, status = 'TRANSFERRED', end_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
                WHERE emp_id = $1 AND is_current = true
            `, [empId]);
        }

        await client.query(`
            INSERT INTO hr_assignments (
                emp_id, org_id, department_id, position_id,
                scope_level, area_code, area_name, status, is_current, note,
                approved_by, approved_at, is_active
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, true)
        `, [
            empId, Number(org_id), Number(department_id), Number(position_id),
            scope_level, area_code || 'TH', area_name || 'ส่วนกลาง', status, isCurrent, note || null,
            isCurrent ? (approver_id || null) : null, isCurrent ? new Date() : null
        ]);
            if (isCurrent) {
             await syncPositionToUserPositions(client, empId, position_id);
            }
        await client.query('COMMIT');
        res.json({
            success: true,
            message: isCurrent ? 'ย้าย/ปรับตำแหน่งและอนุมัติเรียบร้อยแล้ว!' : 'ส่งคำขอย้าย/ปรับตำแหน่งแล้ว (สถานะ: รออนุมัติ)'
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 8. ลบแบบ Soft Delete (ไม่ลบจริง ปรับ is_active = false, status = 'INACTIVE')
app.delete('/api/hr/assignments/:assignmentId', async (req, res) => {
    try {
        await pgPool.query(`
            UPDATE hr_assignments
            SET is_active = false, is_current = false, status = 'INACTIVE', end_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
            WHERE assignment_id = $1
        `, [req.params.assignmentId]);
        res.json({ success: true, message: 'ปิดใช้งานรายการเรียบร้อยแล้ว (Soft Delete)' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 9. เปลี่ยนรหัส PIN อนุมัติส่วนตัว (รองรับทุกระดับเปลี่ยนได้เองในอนาคต)
app.put('/api/hr/approval-pin', async (req, res) => {
    const { account_id, old_pin, new_pin } = req.body;
    if (!account_id || !new_pin || String(new_pin).trim().length < 4) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุรหัส PIN ใหม่อย่างน้อย 4 หลัก' });
    }

    const client = await pgPool.connect();
    try {
        const isOldValid = await verifyApprovalPin(client, account_id, old_pin);
        if (!isOldValid) {
            return res.status(403).json({ success: false, message: 'รหัส PIN เดิมไม่ถูกต้อง' });
        }

        await client.query(`
            INSERT INTO sys_approval_pins (account_id, scope_level, pin_code, is_active, updated_at)
            VALUES ($1, 'PERSONAL', $2, true, CURRENT_TIMESTAMP)
            ON CONFLICT (account_id)
            DO UPDATE SET pin_code = EXCLUDED.pin_code, updated_at = CURRENT_TIMESTAMP
        `, [account_id, String(new_pin).trim()]);

        res.json({ success: true, message: 'เปลี่ยนรหัส PIN อนุมัติส่วนตัวเรียบร้อยแล้ว!' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// ดึงข้อมูลโปรไฟล์เต็มของผู้ใช้งานที่ Login เข้าระบบหลังบ้าน (emp.banrao.life/profile)
// =========================================================================
app.get('/api/admin/profile/:accountId', async (req, res) => {
    const { accountId } = req.params;
    try {
        // 1. ดึงข้อมูลบัญชี + โปรไฟล์ส่วนตัว + รูปโปรไฟล์จาก citizen_profiles_media
        const userRes = await pgPool.query(`
            SELECT
                ua.account_id, ua.profile_id, ua.username_phone, ua.role,
                ua.area_code, ua.is_active, ua.created_at AS join_date,
                to_jsonb(ua) AS ua_json,
                to_jsonb(up) AS up_json,
                up.first_name, up.last_name, up.nickname,
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = ua.profile_id AND cpm.is_active = true
                    LIMIT 1
                ) AS user_image
            FROM user_accounts ua
            LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
            WHERE ua.account_id = $1
            LIMIT 1
        `, [accountId]);

        if (userRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลผู้ใช้งาน' });
        }

        const u = userRes.rows[0];
        const upJson = u.up_json || {};
        const uaJson = u.ua_json || {};

        // ฟังก์ชันช่วยหา URL รูปโปรไฟล์สำรอง
        const findAvatar = (obj) => {
            if (!obj || typeof obj !== 'object') return null;
            const preferred = [
                'profile_image_url', 'avatar_url', 'profile_image', 'profile_pic',
                'profile_picture', 'photo_url', 'image_url', 'picture_url', 'avatar', 'img_url'
            ];
            for (const key of preferred) {
                if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
            }
            for (const [k, v] of Object.entries(obj)) {
                if (/(avatar|image|photo|pic|img)/i.test(k) && typeof v === 'string' && v.trim()) {
                    return v.trim();
                }
            }
            return null;
        };

        // 2. ดึงข้อมูลพนักงานจาก hr_employees
        const empRes = await pgPool.query(`
            SELECT * FROM hr_employees
            WHERE account_id = $1 OR profile_id = $2
            LIMIT 1
        `, [accountId, u.profile_id || null]).catch(() => ({ rows: [] }));
        const emp = empRes.rows[0] || null;

        // 3. ดึงประวัติตำแหน่งงานทั้งหมดจาก hr_assignments
        let assignments = [];
        if (emp?.emp_id) {
            const assignRes = await pgPool.query(`
                SELECT a.assignment_id, a.scope_level, a.area_code, a.area_name,
                       a.status, a.is_current, a.start_date, a.end_date, a.created_at, a.note,
                       o.org_code, o.org_name,
                       d.dept_code, d.department_name,
                       pos.pos_code, pos.position_name
                FROM hr_assignments a
                LEFT JOIN sys_organizations o ON a.org_id = o.org_id
                LEFT JOIN sys_departments d ON a.department_id = d.department_id
                LEFT JOIN sys_positions pos ON a.position_id = pos.position_id
                WHERE a.emp_id = $1 AND COALESCE(a.is_active, true) = true
                ORDER BY a.is_current DESC, COALESCE(a.start_date, a.created_at) DESC
            `, [emp.emp_id]).catch(() => ({ rows: [] }));
            assignments = assignRes.rows;
        }

        // 4. ดึงตำแหน่งสำรองจาก user_positions
        const activePosRes = await pgPool.query(`
            SELECT sp.position_id, sp.pos_code, sp.position_name, sp.position_level
            FROM user_positions upos
            JOIN sys_positions sp ON upos.position_id = sp.position_id
            WHERE upos.account_id = $1 AND COALESCE(upos.is_active, true) = true
        `, [accountId]).catch(() => ({ rows: [] }));

        const currentAssign = assignments.find((a) => a.is_current) || assignments[0] || null;
        const primaryPosition =
            currentAssign?.position_name ||
            activePosRes.rows[0]?.position_name ||
            (u.username_phone === '0000000000' ? 'Super Admin' : u.role || 'ผู้ใช้งานระบบ');

        res.json({
            success: true,
            data: {
                account_id: u.account_id,
                profile_id: u.profile_id,
                username: u.username_phone,
                emp_code: emp?.emp_code || null,
                national_id: emp?.national_id || upJson.national_id || upJson.id_card || upJson.id_card_number || null,
                first_name: emp?.first_name || u.first_name || '',
                last_name: emp?.last_name || u.last_name || '',
                nickname: emp?.nickname || u.nickname || '',
                role: primaryPosition,
                org_name: currentAssign?.org_name || null,
                department_name: currentAssign?.department_name || null,
                scope_level: currentAssign?.scope_level || null,
                area_code: currentAssign?.area_code || u.area_code || 'TH',
                area_name: currentAssign?.area_name || 'ส่วนกลาง',
                email: emp?.email || upJson.email || uaJson.email || '-',
                phone: emp?.phone || u.username_phone || '-',
                birth_date: upJson.birth_date || upJson.date_of_birth || upJson.dob || null,
                gender: upJson.gender || upJson.sex || '-',
                education: upJson.education || upJson.education_level || null,
                join_date: u.join_date || null,
                is_active: Boolean(u.is_active),
                avatar_url: u.user_image || findAvatar(upJson) || findAvatar(uaJson) || null,
                assignments
            }
        });
    } catch (err) {
        console.error('Get Admin Profile Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});



// =========================================================================
// ระบบจัดการผู้ใช้น้ำประปาหมู่บ้าน (Water Supply Management API)
// =========================================================================
// =========================================================================
// ระบบจัดการผู้ใช้น้ำประปาหมู่บ้าน (Water Supply Management API - รองรับ UUID 100%)
// =========================================================================

// 1. ดึงรายชื่อบ้านเลขที่ + สมาชิกในบ้าน + ที่อยู่ละเอียด + รูป + เบอร์โทร
app.get('/api/water/households/:villageId', async (req, res) => {
    const { villageId } = req.params;
    try {
        const result = await pgPool.query(`
            SELECT
                h.household_id,
                to_jsonb(h) AS h_json,
                v.village_no,
                v.village_name,
                t.tambon_name_th,
                am.amphure_name_th,
                pr.province_name_th,
                hm.member_id,
                hm.first_name,
                hm.last_name,
                hm.citizen_id,
                hm.relationship,
                to_jsonb(hm) AS hm_json,
                (
                    SELECT cpm.image_url
                    FROM user_profiles up
                    JOIN citizen_profiles_media cpm ON cpm.profile_id = up.profile_id AND cpm.is_active = true
                    WHERE REGEXP_REPLACE(
                        COALESCE(
                            to_jsonb(up)->>'national_id',
                            to_jsonb(up)->>'citizen_id',
                            to_jsonb(up)->>'id_card',
                            to_jsonb(up)->>'id_card_number',
                            ''
                        ), '[^0-9]', '', 'g'
                    ) = REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                    AND COALESCE(hm.citizen_id::text, '') <> ''
                    LIMIT 1
                ) AS member_image,
                (
                    SELECT ua.username_phone
                    FROM user_profiles up
                    JOIN user_accounts ua ON ua.profile_id = up.profile_id
                    WHERE REGEXP_REPLACE(
                        COALESCE(
                            to_jsonb(up)->>'national_id',
                            to_jsonb(up)->>'citizen_id',
                            to_jsonb(up)->>'id_card',
                            to_jsonb(up)->>'id_card_number',
                            ''
                        ), '[^0-9]', '', 'g'
                    ) = REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                    AND COALESCE(hm.citizen_id::text, '') <> ''
                    LIMIT 1
                ) AS account_phone
            FROM households h
            LEFT JOIN villages v ON h.village_id::text = v.village_id::text
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            LEFT JOIN household_members hm ON hm.household_id::text = h.household_id::text AND hm.status = 'ACTIVE'
            WHERE h.village_id::text = $1::text
            ORDER BY hm.member_id ASC
        `, [String(villageId)]);

        // จัดกลุ่มสมาชิกเข้าตามบ้านเลขที่
        const houseMap = new Map();
        for (const row of result.rows) {
            const hJson = row.h_json || {};
            const hmJson = row.hm_json || {};
            const houseNo = hJson.house_no || hJson.house_number || hJson.address_no || String(row.household_id);

            if (!houseMap.has(row.household_id)) {
                const vName = row.village_name
                    ? (row.village_name.startsWith('บ้าน') ? row.village_name : `บ้าน${row.village_name}`)
                    : '';
                const fullAddress = `บ้านเลขที่ ${houseNo} หมู่ ${row.village_no || '-'} ${vName} ต.${row.tambon_name_th || '-'} อ.${row.amphure_name_th || '-'} จ.${row.province_name_th || '-'}`.trim();

                houseMap.set(row.household_id, {
                    household_id: row.household_id,
                    house_no: houseNo,
                    full_address: fullAddress,
                    members: []
                });
            }
            if (row.member_id) {
                const phone = hmJson.phone || hmJson.phone_number || hmJson.tel || row.account_phone || '';
                houseMap.get(row.household_id).members.push({
                    member_id: row.member_id,
                    first_name: row.first_name,
                    last_name: row.last_name,
                    full_name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
                    phone,
                    relationship: row.relationship || '',
                    member_image: row.member_image || '/profile-img.jpg'
                });
            }
        }

        // เรียงลำดับตามเลขที่บ้านแบบตัวเลข (เช่น 2 มาก่อน 10)
        const sortedHouses = Array.from(houseMap.values()).sort((a, b) =>
            String(a.house_no).localeCompare(String(b.house_no), 'th', { numeric: true })
        );

        res.json({ success: true, data: sortedHouses });
    } catch (err) {
        console.error('Get Water Households Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. ดึงรายชื่อผู้ใช้น้ำทั้งหมดในหมู่บ้าน (ใช้ได้ทั้งหน้าจัดการ และหน้าออกบิลค่าน้ำ)
app.get('/api/water/meters/:villageId', async (req, res) => {
    const { villageId } = req.params;
    try {
        const result = await pgPool.query(`
            SELECT
                wm.*,
                to_jsonb(h) AS h_json,
                to_jsonb(hm) AS hm_json,
                v.village_no,
                v.village_name,
                t.tambon_name_th,
                am.amphure_name_th,
                pr.province_name_th,
                hm.first_name,
                hm.last_name,
                hm.citizen_id,
                (
                    SELECT cpm.image_url
                    FROM user_profiles up
                    JOIN citizen_profiles_media cpm ON cpm.profile_id = up.profile_id AND cpm.is_active = true
                    WHERE REGEXP_REPLACE(
                        COALESCE(
                            to_jsonb(up)->>'national_id',
                            to_jsonb(up)->>'citizen_id',
                            to_jsonb(up)->>'id_card',
                            to_jsonb(up)->>'id_card_number',
                            ''
                        ), '[^0-9]', '', 'g'
                    ) = REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                    AND COALESCE(hm.citizen_id::text, '') <> ''
                    LIMIT 1
                ) AS member_image,
                (
                    SELECT ua.username_phone
                    FROM user_profiles up
                    JOIN user_accounts ua ON ua.profile_id = up.profile_id
                    WHERE REGEXP_REPLACE(
                        COALESCE(
                            to_jsonb(up)->>'national_id',
                            to_jsonb(up)->>'citizen_id',
                            to_jsonb(up)->>'id_card',
                            to_jsonb(up)->>'id_card_number',
                            ''
                        ), '[^0-9]', '', 'g'
                    ) = REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                    AND COALESCE(hm.citizen_id::text, '') <> ''
                    LIMIT 1
                ) AS account_phone
            FROM water_meters wm
            LEFT JOIN households h ON wm.household_id::text = h.household_id::text
            LEFT JOIN household_members hm ON wm.member_id::text = hm.member_id::text
            LEFT JOIN villages v ON wm.village_id::text = v.village_id::text
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            WHERE wm.village_id::text = $1::text AND wm.is_active = true
            ORDER BY wm.meter_id DESC
        `, [String(villageId)]);

        const formatted = result.rows.map((r) => {
            const hJson = r.h_json || {};
            const hmJson = r.hm_json || {};
            const houseNo = hJson.house_no || hJson.house_number || hJson.address_no || '-';
            const phone = hmJson.phone || hmJson.phone_number || hmJson.tel || r.account_phone || '';
            const vName = r.village_name
                ? (r.village_name.startsWith('บ้าน') ? r.village_name : `บ้าน${r.village_name}`)
                : '';

            return {
                ...r,
                house_no: houseNo,
                phone,
                full_name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
                full_address: `บ้านเลขที่ ${houseNo} หมู่ ${r.village_no || '-'} ${vName} ต.${r.tambon_name_th || '-'} อ.${r.amphure_name_th || '-'} จ.${r.province_name_th || '-'}`.trim(),
                member_image: r.member_image || '/profile-img.jpg'
            };
        });

        res.json({ success: true, data: formatted });
    } catch (err) {
        console.error('Get Water Meters Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. เพิ่มผู้ใช้น้ำประปาใหม่ (รองรับทั้ง UUID และตัวเลข)
app.post('/api/water/meters', async (req, res) => {
    const {
        village_id, household_id, member_id, meter_code, meter_photo_url,
        meter_status, payment_status, latitude, longitude, last_meter_reading, note, changed_by
    } = req.body;

    if (!village_id || !household_id || !member_id || !meter_code) {
        return res.status(400).json({ success: false, message: 'กรุณาเลือกบ้านเลขที่ ผู้ใช้น้ำ และกรอกเลขมิเตอร์ให้ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const insertRes = await client.query(`
            INSERT INTO water_meters (
                village_id, household_id, member_id, meter_code, meter_photo_url,
                meter_status, payment_status, latitude, longitude, last_meter_reading, note
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `, [
            String(village_id), String(household_id), String(member_id), meter_code.trim(),
            meter_photo_url || null, meter_status || 'ACTIVE', payment_status || 'PAID',
            latitude || null, longitude || null, Number(last_meter_reading || 0), note || null
        ]);

        const newMeter = insertRes.rows[0];

        await client.query(`
            INSERT INTO water_meter_status_logs (meter_id, meter_status, payment_status, note, changed_by)
            VALUES ($1, $2, $3, $4, $5)
        `, [newMeter.meter_id, newMeter.meter_status, newMeter.payment_status, 'ลงทะเบียนผู้ใช้น้ำใหม่', changed_by || 'SYSTEM']);

        await client.query('COMMIT');
        res.json({ success: true, message: 'เพิ่มผู้ใช้น้ำประปาเรียบร้อยแล้ว', data: newMeter });
    } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505') {
            return res.status(400).json({ success: false, message: 'เลขมิเตอร์นี้มีอยู่ในระบบแล้ว' });
        }
        console.error('Create Water Meter Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});
// 4. แก้ไขข้อมูลมิเตอร์ / อัปเดตสถานะ / พิกัด GPS
app.put('/api/water/meters/:meterId', async (req, res) => {
    const { meterId } = req.params;
    const {
        meter_code, meter_photo_url, meter_status, payment_status,
        latitude, longitude, last_meter_reading, note, changed_by
    } = req.body;

    const cleanMeterCode = String(meter_code || '').trim();
    if (!cleanMeterCode) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุเลขมิเตอร์น้ำ' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        await client.query(`
            UPDATE water_meters
            SET meter_code = $1, meter_photo_url = $2, meter_status = $3, payment_status = $4,
                latitude = $5, longitude = $6, last_meter_reading = $7, note = $8, updated_at = CURRENT_TIMESTAMP
            WHERE meter_id = $9
        `, [
            cleanMeterCode, meter_photo_url || null, meter_status || 'ACTIVE', payment_status || 'PAID',
            latitude || null, longitude || null, Number(last_meter_reading || 0), note || null, meterId
        ]);

        await client.query(`
            INSERT INTO water_meter_status_logs (meter_id, meter_status, payment_status, note, changed_by)
            VALUES ($1, $2, $3, $4, $5)
        `, [meterId, meter_status || 'ACTIVE', payment_status || 'PAID', note || 'อัปเดตข้อมูลมิเตอร์', changed_by || 'SYSTEM']);

        await client.query('COMMIT');
        res.json({ success: true, message: 'อัปเดตข้อมูลผู้ใช้น้ำเรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505') {
            return res.status(400).json({ success: false, message: 'เลขมิเตอร์นี้มีอยู่ในระบบแล้ว' });
        }
        console.error('Update Water Meter Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 5. ลบผู้ใช้น้ำ (Soft Delete ไม่ลบประวัติจริง)
app.delete('/api/water/meters/:meterId', async (req, res) => {
    try {
        await pgPool.query(`UPDATE water_meters SET is_active = false, updated_at = CURRENT_TIMESTAMP WHERE meter_id = $1`, [req.params.meterId]);
        res.json({ success: true, message: 'ปิดใช้งานรายการผู้ใช้น้ำเรียบร้อยแล้ว' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// ระบบจดมิเตอร์ ออกบิล ค่าจ้างคนจดมิเตอร์ รอบวันที่เก็บ และยอดค้างชำระย้อนหลัง
// =========================================================================
// =========================================================================
// Helper: ดึงข้อมูลหัวสลิปของหมู่บ้าน (ชื่อหมู่บ้าน + ที่อยู่เต็มถึงจังหวัด + ประธานกรรมการ)
// =========================================================================
async function getVillageSlipHeader(villageId, savedSettings = null) {
    let villageRow = null;
    try {
        const vRes = await pgPool.query(`
            SELECT
                v.village_no,
                v.village_name,
                t.tambon_name_th,
                am.amphure_name_th,
                pr.province_name_th
            FROM villages v
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            WHERE v.village_id::text = $1::text
            LIMIT 1
        `, [String(villageId)]);
        villageRow = vRes.rows[0] || null;
    } catch (e) {
        console.error('Fetch village header error:', e.message);
    }

    // จัดรูปแบบชื่อหมู่บ้านไม่ให้ซ้ำคำว่า "บ้าน" (เช่น บ้านขมวด -> หมู่บ้านขมวด)
    const rawName = String(villageRow?.village_name || '').trim();
    let villageTitle = 'หมู่บ้านประปาชุมชน';
    if (rawName) {
        if (rawName.startsWith('หมู่บ้าน')) villageTitle = rawName;
        else if (rawName.startsWith('บ้าน')) villageTitle = `หมู่${rawName}`;
        else villageTitle = `หมู่บ้าน${rawName}`;
    }

    const addrParts = [];
    if (villageRow?.village_no) addrParts.push(`หมู่ที่ ${villageRow.village_no}`);
    if (villageRow?.tambon_name_th) addrParts.push(`ต.${villageRow.tambon_name_th}`);
    if (villageRow?.amphure_name_th) addrParts.push(`อ.${villageRow.amphure_name_th}`);
    if (villageRow?.province_name_th) addrParts.push(`จ.${villageRow.province_name_th}`);
    const villageFullAddress = addrParts.join(' ');

    // ดึงชื่อประธานกรรมการ (ใช้ค่าที่ตั้งไว้ก่อน ถ้าว่างให้ดึงอัตโนมัติจากผังคณะกรรมการน้ำประปาหมู่บ้าน)
    let presidentName = String(savedSettings?.president_name || '').trim();
    let presidentPosition = 'ประธานกรรมการน้ำประปาหมู่บ้าน';

    if (!presidentName) {
        try {
            const pRes = await pgPool.query(`
                SELECT
                    sp.position_name,
                    COALESCE(p.first_name, hm.first_name) AS first_name,
                    COALESCE(p.last_name, hm.last_name) AS last_name
                FROM user_positions upos
                JOIN community_committees cc ON upos.committee_id::text = cc.committee_id::text
                LEFT JOIN sys_positions sp ON upos.position_id = sp.position_id
                LEFT JOIN user_accounts a ON upos.account_id::text = a.account_id::text
                LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
                LEFT JOIN household_members hm ON upos.account_id::text = hm.member_id::text
                WHERE cc.village_id::text = $1::text
                  AND (
                      cc.committee_name LIKE '%น้ำ%'
                      OR cc.committee_name LIKE '%ประปา%'
                      OR cc.committee_name LIKE '%ปะปา%'
                  )
                  AND sp.position_name LIKE '%ประธาน%'
                ORDER BY upos.id ASC
                LIMIT 1
            `, [String(villageId)]);

            if (pRes.rows.length > 0) {
                const pr = pRes.rows[0];
                presidentName = `${pr.first_name || ''} ${pr.last_name || ''}`.trim();
                if (pr.position_name) presidentPosition = pr.position_name;
            }
        } catch (e) {
            console.error('Auto-fetch water president error:', e.message);
        }
    }

    return {
        village_name: rawName,
        village_no: villageRow?.village_no || '',
        tambon_name_th: villageRow?.tambon_name_th || '',
        amphure_name_th: villageRow?.amphure_name_th || '',
        province_name_th: villageRow?.province_name_th || '',
        village_title: villageTitle,
        village_full_address: villageFullAddress,
        president_name: presidentName,
        president_position: presidentPosition
    };
}

// 6. ดึงการตั้งค่าเรทค่าน้ำ ค่าจ้างคนจดมิเตอร์ รอบวันเก็บ/ครบกำหนด ประธานกรรมการ และบัญชีรับเงิน
app.get('/api/water/settings/:villageId', async (req, res) => {
    const { villageId } = req.params;
    try {
        const result = await pgPool.query(
            `SELECT * FROM water_settings WHERE village_id = $1 LIMIT 1`,
            [String(villageId)]
        );
        const settings = result.rows[0] || {
            village_id: String(villageId),
            unit_rate: 7,
            meter_fee: 10,
            reader_fee: 5,
            reading_day: 25,
            due_day: 5,
            due_next_month: true,
            bank_name: '',
            account_name: '',
            account_number: '',
            promptpay_id: '',
            president_name: ''
        };
        const villageInfo = await getVillageSlipHeader(villageId, settings);
        res.json({ success: true, data: settings, village_info: villageInfo });
    } catch (err) {
        console.error('Get Water Settings Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});
// 7. บันทึกการตั้งค่าทั่วไป (รอบวันเก็บ / หัวสลิป / บัญชีรับเงิน — ไม่แก้ราคาตรงนี้ ต้องผ่านรหัสประธาน)
app.put('/api/water/settings/:villageId', async (req, res) => {
    const { villageId } = req.params;
    const {
        reading_day, due_day, due_next_month,
        bank_name, account_name, account_number, promptpay_id, president_name, updated_by
    } = req.body;
    try {
        const result = await pgPool.query(`
            INSERT INTO water_settings (
                village_id, reading_day, due_day, due_next_month,
                bank_name, account_name, account_number, promptpay_id, president_name, updated_by, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
            ON CONFLICT (village_id) DO UPDATE SET
                reading_day = EXCLUDED.reading_day,
                due_day = EXCLUDED.due_day,
                due_next_month = EXCLUDED.due_next_month,
                bank_name = EXCLUDED.bank_name,
                account_name = EXCLUDED.account_name,
                account_number = EXCLUDED.account_number,
                promptpay_id = EXCLUDED.promptpay_id,
                president_name = EXCLUDED.president_name,
                updated_by = EXCLUDED.updated_by,
                updated_at = CURRENT_TIMESTAMP
            RETURNING *
        `, [
            String(villageId),
            Math.min(31, Math.max(1, Number(reading_day ?? 25))),
            Math.min(31, Math.max(1, Number(due_day ?? 5))),
            due_next_month !== undefined ? Boolean(due_next_month) : true,
            bank_name || '',
            account_name || '',
            account_number || '',
            String(promptpay_id || '').replace(/\D/g, ''),
            president_name || '',
            updated_by || 'ADMIN'
        ]);
        const villageInfo = await getVillageSlipHeader(villageId, result.rows[0]);
        res.json({
            success: true,
            message: 'บันทึกการตั้งค่ารอบเก็บเงินและบัญชีรับเงินเรียบร้อยแล้ว',
            data: result.rows[0],
            village_info: villageInfo
        });
    } catch (err) {
        console.error('Save Water Settings Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// ระบบตั้งราคาค่าน้ำ / ค่ารักษามิเตอร์ / ค่าเก็บ (ต้องใช้รหัสอนุมัติของประธานกรรมการทุกครั้ง)
// =========================================================================
const hashWaterApprovalPin = (pin) => {
    const cryptoMod = require('crypto');
    return cryptoMod.createHash('sha256').update(`banrao_water_pin::${String(pin || '').trim()}`).digest('hex');
};

// ตรวจสอบรหัสอนุมัติของประธาน (รองรับทั้งรหัสอนุมัติประธานที่ตั้งไว้ และรหัสผ่านบัญชีของประธานกรรมการ)
async function verifyWaterPresidentCode(client, villageId, inputCode, savedSettings) {
    const cleanCode = String(inputCode || '').trim();
    if (!cleanCode) return false;

    // 1. ตรวจกับรหัสอนุมัติประธาน (president_pin_hash) ใน water_settings
    if (savedSettings?.president_pin_hash) {
        if (hashWaterApprovalPin(cleanCode) === savedSettings.president_pin_hash) {
            return true;
        }
    }

    // 2. ตรวจสำรองกับรหัสผ่านบัญชี (user_accounts) ของประธานกรรมการในผังน้ำประปา
    try {
        const pRes = await client.query(`
            SELECT ua.password_hash, to_jsonb(ua) AS ua_json
            FROM user_positions upos
            JOIN community_committees cc ON upos.committee_id::text = cc.committee_id::text
            LEFT JOIN sys_positions sp ON upos.position_id = sp.position_id
            LEFT JOIN household_members hm ON upos.account_id::text = hm.member_id::text
            LEFT JOIN user_profiles up ON (
                REGEXP_REPLACE(
                    COALESCE(to_jsonb(up)->>'national_id', to_jsonb(up)->>'citizen_id', to_jsonb(up)->>'id_card', ''),
                    '[^0-9]', '', 'g'
                ) = REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                AND COALESCE(hm.citizen_id::text, '') <> ''
            )
            LEFT JOIN user_accounts ua ON (
                ua.account_id::text = upos.account_id::text
                OR ua.profile_id = up.profile_id
            )
            WHERE cc.village_id::text = $1::text
              AND (cc.committee_name LIKE '%น้ำ%' OR cc.committee_name LIKE '%ประปา%' OR cc.committee_name LIKE '%ปะปา%')
              AND sp.position_name LIKE '%ประธาน%'
              AND ua.account_id IS NOT NULL
            LIMIT 1
        `, [String(villageId)]);

        if (pRes.rows.length > 0) {
            const row = pRes.rows[0];
            const uaJson = row.ua_json || {};
            if (uaJson.pin_code && String(uaJson.pin_code) === cleanCode) return true;
            if (row.password_hash && typeof bcrypt !== 'undefined') {
                const isMatch = await bcrypt.compare(cleanCode, row.password_hash).catch(() => false);
                if (isMatch) return true;
            }
        }
    } catch (e) {
        console.error('Verify president account password fallback error:', e.message);
    }

    return false;
}

// 12. ดึงข้อมูลราคาปัจจุบัน สถานะรหัสอนุมัติประธาน และประวัติการปรับราคา
app.get('/api/water/rates/:villageId', async (req, res) => {
    const { villageId } = req.params;
    try {
        const setRes = await pgPool.query(
            `SELECT * FROM water_settings WHERE village_id = $1 LIMIT 1`,
            [String(villageId)]
        );
        const settings = setRes.rows[0] || {
            village_id: String(villageId),
            unit_rate: 7,
            meter_fee: 10,
            reader_fee: 5,
            president_name: '',
            president_pin_hash: ''
        };
        const villageInfo = await getVillageSlipHeader(villageId, settings);
        const logsRes = await pgPool.query(`
            SELECT * FROM water_rate_change_logs
            WHERE village_id = $1
            ORDER BY created_at DESC
            LIMIT 30
        `, [String(villageId)]);

        res.json({
            success: true,
            data: {
                unit_rate: Number(settings.unit_rate ?? 7),
                meter_fee: Number(settings.meter_fee ?? 10),
                reader_fee: Number(settings.reader_fee ?? 5),
                has_president_pin: Boolean(settings.president_pin_hash),
                president_name: settings.president_name || villageInfo.president_name || '',
                village_title: villageInfo.village_title
            },
            logs: logsRes.rows
        });
    } catch (err) {
        console.error('Get Water Rates Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 13. ตั้ง / เปลี่ยนรหัสอนุมัติของประธานกรรมการ
app.post('/api/water/rates/:villageId/setup-pin', async (req, res) => {
    const { villageId } = req.params;
    const { old_pin, new_pin, updated_by } = req.body;

    if (!new_pin || String(new_pin).trim().length < 4) {
        return res.status(400).json({ success: false, message: 'กรุณากำหนดรหัสอนุมัติอย่างน้อย 4 ตัวอักษร/ตัวเลข' });
    }

    const client = await pgPool.connect();
    try {
        const setRes = await client.query(
            `SELECT * FROM water_settings WHERE village_id = $1 LIMIT 1`,
            [String(villageId)]
        );
        const existing = setRes.rows[0];

        // หากเคยตั้งรหัสไว้แล้ว ต้องยืนยันรหัสเดิมก่อนเปลี่ยน
        if (existing?.president_pin_hash) {
            const ok = await verifyWaterPresidentCode(client, villageId, old_pin, existing);
            if (!ok) {
                return res.status(403).json({ success: false, message: 'รหัสอนุมัติเดิมของประธานไม่ถูกต้อง' });
            }
        }

        const hashed = hashWaterApprovalPin(new_pin);
        await client.query(`
            INSERT INTO water_settings (village_id, president_pin_hash, updated_by, updated_at)
            VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
            ON CONFLICT (village_id) DO UPDATE SET
                president_pin_hash = EXCLUDED.president_pin_hash,
                updated_by = EXCLUDED.updated_by,
                updated_at = CURRENT_TIMESTAMP
        `, [String(villageId), hashed, updated_by || 'PRESIDENT']);

        res.json({ success: true, message: 'บันทึกรหัสอนุมัติของประธานกรรมการเรียบร้อยแล้ว' });
    } catch (err) {
        console.error('Setup President PIN Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 14. ปรับราคาค่าน้ำ / ค่ารักษามิเตอร์ / ค่าเก็บ (ต้องยืนยันรหัสของประธานทุกครั้ง + เก็บประวัติ)
app.put('/api/water/rates/:villageId', async (req, res) => {
    const { villageId } = req.params;
    const { unit_rate, meter_fee, reader_fee, approval_code, reason, changed_by } = req.body;

    if (!approval_code || !String(approval_code).trim()) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัสอนุมัติของประธานกรรมการ' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const setRes = await client.query(
            `SELECT * FROM water_settings WHERE village_id = $1 LIMIT 1`,
            [String(villageId)]
        );
        const existing = setRes.rows[0] || { unit_rate: 7, meter_fee: 10, reader_fee: 5, president_pin_hash: '' };

        const isApproved = await verifyWaterPresidentCode(client, villageId, approval_code, existing);
        if (!isApproved) {
            await client.query('ROLLBACK');
            return res.status(403).json({
                success: false,
                message: 'รหัสอนุมัติของประธานกรรมการไม่ถูกต้อง (ไม่อนุญาตให้เปลี่ยนแปลงราคา)'
            });
        }

        const villageInfo = await getVillageSlipHeader(villageId, existing);
        const presidentName = existing.president_name || villageInfo.president_name || 'ประธานกรรมการ';

        const newUnit = Number(unit_rate ?? existing.unit_rate ?? 7);
        const newMeter = Number(meter_fee ?? existing.meter_fee ?? 10);
        const newReader = Number(reader_fee ?? existing.reader_fee ?? 5);

        const updatedRes = await client.query(`
            INSERT INTO water_settings (
                village_id, unit_rate, meter_fee, reader_fee, updated_by, updated_at
            ) VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
            ON CONFLICT (village_id) DO UPDATE SET
                unit_rate = EXCLUDED.unit_rate,
                meter_fee = EXCLUDED.meter_fee,
                reader_fee = EXCLUDED.reader_fee,
                updated_by = EXCLUDED.updated_by,
                updated_at = CURRENT_TIMESTAMP
            RETURNING *
        `, [String(villageId), newUnit, newMeter, newReader, changed_by || presidentName]);

        await client.query(`
            INSERT INTO water_rate_change_logs (
                village_id, old_unit_rate, new_unit_rate,
                old_meter_fee, new_meter_fee,
                old_reader_fee, new_reader_fee,
                approved_by_president, changed_by, reason
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        `, [
            String(villageId),
            Number(existing.unit_rate ?? 7), newUnit,
            Number(existing.meter_fee ?? 10), newMeter,
            Number(existing.reader_fee ?? 5), newReader,
            presidentName,
            changed_by || 'ADMIN',
            reason || 'ปรับอัตราค่าน้ำประปาหมู่บ้าน'
        ]);

        await client.query('COMMIT');
        res.json({
            success: true,
            message: 'ประธานกรรมการอนุมัติการปรับราคาค่าน้ำเรียบร้อยแล้ว',
            data: updatedRes.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Update Water Rates Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});
// =========================================================================
// 🌟 ระบบเอกสารน้ำประปา V2: แยกใบแจ้งหนี้/ใบเสร็จ + Snapshot + ล็อกห้ามลบ + ยกเลิก (Void)
// =========================================================================

// ตัวช่วยดึงข้อมูล Snapshot ณ วันที่ออกเอกสาร/รับเงิน (เปลี่ยนกรรมการในอนาคต บิลเก่าไม่เปลี่ยนตาม)
async function buildWaterBillSnapshot(client, { villageId, meterId, householdId, memberId, readerAccountId, readerNameInput }) {
    const setRes = await client.query(
        `SELECT * FROM water_settings WHERE village_id::text = $1::text LIMIT 1`,
        [String(villageId)]
    ).catch(() => ({ rows: [] }));
    const settings = setRes.rows[0] || null;
    const header = typeof getVillageSlipHeader === 'function'
        ? await getVillageSlipHeader(villageId, settings).catch(() => null)
        : null;

    // ดึงชื่อผู้ใหญ่บ้าน / ประธานประปา / เหรัญญิก ณ ปัจจุบันเพื่อเก็บเป็น Snapshot
    const vRes = await client.query(`
        SELECT v.village_name, v.village_no, t.tambon_name_th, am.amphure_name_th, pr.province_name_th,
               COALESCE(hp.first_name || ' ' || hp.last_name, '') AS headman_name
        FROM villages v
        LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
        LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
        LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
        LEFT JOIN user_accounts ha ON v.headman_account_id = ha.account_id
        LEFT JOIN user_profiles hp ON ha.profile_id = hp.profile_id
        WHERE v.village_id::text = $1::text
        LIMIT 1
    `, [String(villageId)]).catch(() => ({ rows: [] }));
    const vRow = vRes.rows[0] || {};

    const waterOfficersRes = await client.query(`
        SELECT up.role_template_code,
               COALESCE(prof.first_name || ' ' || prof.last_name, hm.first_name || ' ' || hm.last_name, '') AS full_name
        FROM user_positions up
        LEFT JOIN user_accounts ua ON up.account_id = ua.account_id
        LEFT JOIN user_profiles prof ON ua.profile_id = prof.profile_id
        LEFT JOIN household_members hm ON up.member_id IS NOT NULL AND hm.member_id::text = up.member_id::text
        WHERE up.village_id::text = $1::text
          AND up.is_active = true
          AND up.status = 'ACTIVE'
          AND up.role_template_code IN ('WATER_PRESIDENT', 'WATER_TREASURER')
        ORDER BY up.approved_at DESC NULLS LAST, up.id DESC
    `, [String(villageId)]).catch(() => ({ rows: [] }));

    const activePresident = waterOfficersRes.rows.find((r) => r.role_template_code === 'WATER_PRESIDENT')?.full_name?.trim() || '';
    const activeTreasurer = waterOfficersRes.rows.find((r) => r.role_template_code === 'WATER_TREASURER')?.full_name?.trim() || '';

    const meterRes = await client.query(`
        SELECT wm.meter_code, to_jsonb(h) AS h_json, hm.first_name, hm.last_name
        FROM water_meters wm
        LEFT JOIN households h ON wm.household_id::text = h.household_id::text
        LEFT JOIN household_members hm ON wm.member_id::text = hm.member_id::text
        WHERE wm.meter_id = $1
        LIMIT 1
    `, [Number(meterId)]).catch(() => ({ rows: [] }));
    const mRow = meterRes.rows[0] || {};
    const hj = mRow.h_json || {};

    const vName = vRow.village_name
        ? (vRow.village_name.startsWith('บ้าน') ? vRow.village_name : `บ้าน${vRow.village_name}`)
        : (header?.village_title || '');
    const vFullAddr = header?.village_full_address || [
        vRow.village_no ? `หมู่ที่ ${vRow.village_no}` : '',
        vName,
        vRow.tambon_name_th ? `ต.${vRow.tambon_name_th}` : '',
        vRow.amphure_name_th ? `อ.${vRow.amphure_name_th}` : '',
        vRow.province_name_th ? `จ.${vRow.province_name_th}` : ''
    ].filter(Boolean).join(' ');

    return {
        snapshot_village_name: header?.village_title || vName || null,
        snapshot_village_address: vFullAddr || null,
        snapshot_headman_name: vRow.headman_name?.trim() || null,
        snapshot_president_name: (settings?.president_name || '').trim() || activePresident || header?.president_name || null,
        snapshot_treasurer_name: activeTreasurer || null,
        snapshot_reader_account_id: isValidUuidV3(readerAccountId) ? readerAccountId : null,
        snapshot_reader_name: (readerNameInput || '').trim() || null,
        snapshot_customer_name: `${mRow.first_name || ''} ${mRow.last_name || ''}`.trim() || null,
        snapshot_house_no: hj.house_no || hj.house_number || hj.address_no || null,
        snapshot_meter_no: mRow.meter_code || null
    };
}

// คำนวณสถานะมิเตอร์ใหม่ (นับเฉพาะบิลที่ยังไม่ถูกยกเลิก)
async function recalcMeterPaymentStatus(client, meterId) {
    const unpaidCheck = await client.query(`
        SELECT COUNT(*)::int AS cnt
        FROM water_bills
        WHERE meter_id = $1
          AND COALESCE(is_voided, false) = false
          AND payment_status <> 'PAID'
    `, [Number(meterId)]);
    const meterPayStatus = unpaidCheck.rows[0].cnt > 0 ? 'OVERDUE' : 'PAID';
    await client.query(
        `UPDATE water_meters SET payment_status = $1, updated_at = CURRENT_TIMESTAMP WHERE meter_id = $2`,
        [meterPayStatus, Number(meterId)]
    );
    return meterPayStatus;
}


// 8. ดึงรายการจดมิเตอร์และบิลประจำเดือนของหมู่บ้าน (ดึงเบอร์โทรจาก user_accounts/user_profiles + ชื่อผู้ใช้น้ำครบ 100%)
app.get('/api/water/bills/:villageId', async (req, res) => {
    const { villageId } = req.params;
    const billingMonth = req.query.month || new Date().toISOString().slice(0, 7);

    try {
        const setRes = await pgPool.query(
            `SELECT * FROM water_settings WHERE village_id::text = $1::text LIMIT 1`,
            [String(villageId)]
        );
        const settings = setRes.rows[0] || {
            unit_rate: 7, meter_fee: 10, reader_fee: 5,
            reading_day: 25, due_day: 5, due_next_month: true,
            bank_name: '', account_name: '', account_number: '', promptpay_id: '', president_name: ''
        };
        const villageInfo = typeof getVillageSlipHeader === 'function'
            ? await getVillageSlipHeader(villageId, settings)
            : { village_title: 'หมู่บ้านประปาชุมชน', village_full_address: '', president_name: settings.president_name || '' };

        const metersRes = await pgPool.query(`
            SELECT
                wm.meter_id,
                wm.meter_code,
                wm.household_id,
                wm.member_id,
                wm.meter_status,
                wm.last_meter_reading,
                to_jsonb(wm) AS wm_json,
                to_jsonb(h) AS h_json,
                hm.first_name,
                hm.last_name,
                to_jsonb(hm) AS hm_json,
                to_jsonb(up) AS up_json,
                ua.username_phone AS account_phone,
                v.village_no,
                v.village_name,
                t.tambon_name_th,
                am.amphure_name_th,
                pr.province_name_th,
                COALESCE(media.image_url, '/profile-img.jpg') AS member_image,
                wb.bill_id,
                wb.bill_no,
                wb.billing_month,
                wb.previous_reading,
                wb.current_reading,
                wb.units_used,
                wb.unit_rate,
                wb.meter_fee,
                COALESCE(wb.reader_fee, 0) AS reader_fee,
                wb.total_amount,
                wb.reading_date,
                wb.due_date,
                wb.reading_photo_url,
                wb.visit_status,
                wb.payment_status AS bill_payment_status,
                wb.payment_method,
                wb.slip_url,
                wb.note AS bill_note,
                wb.recorded_by,
                wb.paid_at,
                COALESCE(wb.document_stage, CASE WHEN wb.payment_status = 'PAID' THEN 'RECEIPT' ELSE 'INVOICE' END) AS document_stage,
                wb.receipt_no,
                wb.receipt_issued_at,
                COALESCE(wb.is_locked, wb.payment_status = 'PAID') AS is_locked,
                COALESCE(wb.is_voided, false) AS is_voided,
                wb.snapshot_village_name,
                wb.snapshot_village_address,
                wb.snapshot_headman_name,
                wb.snapshot_president_name,
                wb.snapshot_treasurer_name,
                wb.snapshot_reader_name,
                wb.snapshot_receiver_name,
                wb.snapshot_customer_name,
                wb.snapshot_house_no,
                wb.snapshot_meter_no
            FROM water_meters wm
            LEFT JOIN households h ON wm.household_id::text = h.household_id::text
            LEFT JOIN household_members hm ON wm.member_id::text = hm.member_id::text
            LEFT JOIN villages v ON wm.village_id::text = v.village_id::text
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            LEFT JOIN LATERAL (
                SELECT p.* FROM user_profiles p
                WHERE COALESCE(hm.citizen_id::text, '') <> ''
                  AND REGEXP_REPLACE(COALESCE(p.citizen_id, ''), '[^0-9]', '', 'g') = REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                LIMIT 1
            ) up ON true
            LEFT JOIN LATERAL (
                SELECT a.username_phone FROM user_accounts a
                WHERE a.profile_id = up.profile_id
                LIMIT 1
            ) ua ON true
            LEFT JOIN LATERAL (
                SELECT cpm.image_url FROM citizen_profiles_media cpm
                WHERE cpm.profile_id = up.profile_id AND cpm.is_active = true
                LIMIT 1
            ) media ON true
            LEFT JOIN water_bills wb
                ON wb.meter_id = wm.meter_id
               AND wb.billing_month = $2
               AND COALESCE(wb.is_voided, false) = false
            WHERE wm.village_id::text = $1::text
              AND wm.is_active = true
            ORDER BY COALESCE(to_jsonb(h)->>'house_no', to_jsonb(h)->>'house_number', ''), wm.meter_id ASC
        `, [String(villageId), billingMonth]);

        const arrearsRes = await pgPool.query(`
            SELECT bill_id, bill_no, meter_id, billing_month, total_amount
            FROM water_bills
            WHERE village_id::text = $1::text
              AND billing_month < $2
              AND COALESCE(is_voided, false) = false
              AND payment_status <> 'PAID'
            ORDER BY billing_month ASC
        `, [String(villageId), billingMonth]);

        const arrearsByMeter = {};
        for (const a of arrearsRes.rows) {
            if (!arrearsByMeter[a.meter_id]) arrearsByMeter[a.meter_id] = [];
            arrearsByMeter[a.meter_id].push(a);
        }

        const voidedRes = await pgPool.query(`
            SELECT
                wb.bill_id, wb.bill_no, wb.receipt_no, wb.billing_month, wb.total_amount,
                wb.units_used, wb.previous_reading, wb.current_reading,
                wb.voided_at, wb.voided_by_name, wb.void_reason,
                COALESCE(wb.snapshot_house_no, to_jsonb(h)->>'house_no', '-') AS house_no,
                COALESCE(wb.snapshot_meter_no, wm.meter_code, '-') AS meter_code,
                COALESCE(wb.snapshot_customer_name, hm.first_name || ' ' || hm.last_name, '-') AS full_name,
                COALESCE(wb.snapshot_reader_name, wb.recorded_by, '-') AS reader_name
            FROM water_bills wb
            LEFT JOIN water_meters wm ON wb.meter_id = wm.meter_id
            LEFT JOIN households h ON wb.household_id::text = h.household_id::text
            LEFT JOIN household_members hm ON wb.member_id::text = hm.member_id::text
            WHERE wb.village_id::text = $1::text
              AND wb.billing_month = $2
              AND COALESCE(wb.is_voided, false) = true
            ORDER BY wb.voided_at DESC NULLS LAST, wb.bill_id DESC
        `, [String(villageId), billingMonth]);

        const summary = {
            total_meters: metersRes.rows.length,
            recorded_count: 0,
            unrecorded_count: 0,
            paid_count: 0,
            unpaid_count: 0,
            not_found_count: 0,
            collected_total: 0,
            collected_cash: 0,
            collected_qr: 0,
            unpaid_amount: 0,
            total_arrears_previous: 0,
            total_reader_fee: 0,
            voided_count: voidedRes.rows.length
        };

        const data = metersRes.rows.map((r) => {
            const hj = r.h_json || {};
            const hmj = r.hm_json || {};
            const wmj = r.wm_json || {};
            const upj = r.up_json || {};
            const houseNo = r.snapshot_house_no || hj.house_no || hj.house_number || hj.address_no || '-';
            const vName = r.village_name
                ? (r.village_name.startsWith('บ้าน') ? r.village_name : `บ้าน${r.village_name}`)
                : '';
            const fullName =
                (r.snapshot_customer_name || '').trim() ||
                `${r.first_name || ''} ${r.last_name || ''}`.trim() ||
                `${upj.first_name || ''} ${upj.last_name || ''}`.trim() ||
                '-';
            const fullAddress = `บ้านเลขที่ ${houseNo} หมู่ ${r.village_no || '-'} ${vName} ต.${r.tambon_name_th || '-'} อ.${r.amphure_name_th || '-'} จ.${r.province_name_th || '-'}`.trim();
            const resolvedPhone =
                hmj.phone || hmj.phone_number || hmj.tel ||
                wmj.phone || wmj.contact_phone || wmj.phone_number ||
                upj.phone || upj.phone_number || upj.tel ||
                r.account_phone || '';

            const arrearsList = arrearsByMeter[r.meter_id] || [];
            const arrearsTotal = arrearsList.reduce((s, a) => s + Number(a.total_amount || 0), 0);
            summary.total_arrears_previous += arrearsTotal;

            if (r.bill_id) {
                summary.recorded_count += 1;
                summary.total_reader_fee += Number(r.reader_fee || 0);
                if (r.bill_payment_status === 'PAID') {
                    summary.paid_count += 1;
                    summary.collected_total += Number(r.total_amount || 0);
                    if (r.payment_method === 'CASH') summary.collected_cash += Number(r.total_amount || 0);
                    else summary.collected_qr += Number(r.total_amount || 0);
                } else {
                    summary.unpaid_count += 1;
                    summary.unpaid_amount += Number(r.total_amount || 0);
                    if (r.visit_status === 'NOT_FOUND') summary.not_found_count += 1;
                }
            } else {
                summary.unrecorded_count += 1;
            }

            return {
                ...r,
                house_no: houseNo,
                full_name: fullName,
                full_address: fullAddress,
                phone: resolvedPhone,
                latitude: wmj.latitude ?? wmj.lat ?? null,
                longitude: wmj.longitude ?? wmj.lng ?? null,
                arrears_list: arrearsList,
                arrears_total: arrearsTotal,
                grand_total_with_arrears: Number(r.total_amount || 0) + arrearsTotal
            };
        });

        res.json({
            success: true,
            settings,
            village_info: villageInfo,
            summary,
            data,
            voided_bills: voidedRes.rows
        });
    } catch (err) {
        console.error('Get Water Bills Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// 9. บันทึกการจดมิเตอร์ -> ออก "ใบแจ้งหนี้" (หรือ "ใบเสร็จรับเงิน" ทันทีถ้าจ่ายสด/QR) + เก็บ Snapshot (แก้พารามิเตอร์ไม่ซ้ำ 100%)
app.post('/api/water/bills', async (req, res) => {
    const {
        village_id, meter_id, household_id, member_id, billing_month,
        previous_reading, current_reading, unit_rate, meter_fee, reader_fee,
        reading_date, due_date, reading_photo_url, visit_status,
        payment_status, payment_method, slip_url, note, recorded_by
    } = req.body;

    if (!meter_id || !billing_month) {
        return res.status(400).json({ success: false, message: 'ข้อมูลมิเตอร์หรือรอบเดือนไม่ครบถ้วน' });
    }

    const prevNum = Number(previous_reading || 0);
    const currNum = Number(current_reading || 0);
    if (currNum < prevNum) {
        return res.status(400).json({ success: false, message: 'เลขมิเตอร์ครั้งนี้ต้องไม่น้อยกว่าเลขมิเตอร์เดือนก่อน' });
    }

    const decoded = verifyRequestJwt(req);
    const actorAccountId = decoded?.account_id || req.headers['x-account-id'] || null;

    const unitsUsed = Number((currNum - prevNum).toFixed(2));
    const rate = Number(unit_rate || 0);
    const fee = Number(meter_fee || 0);
    const rFee = Number(reader_fee || 0);
    const totalAmount = Number((unitsUsed * rate + fee + rFee).toFixed(2));
    const finalPaymentStatus = payment_status || 'UNPAID';
    const isPaidNow = finalPaymentStatus === 'PAID';
    const finalMethod = isPaidNow ? (payment_method || 'CASH') : 'NONE';
    const docStage = isPaidNow ? 'RECEIPT' : 'INVOICE';

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const existingRes = await client.query(`
            SELECT * FROM water_bills
            WHERE meter_id = $1
              AND billing_month = $2
              AND COALESCE(is_voided, false) = false
            LIMIT 1
        `, [Number(meter_id), billing_month]);

        const existing = existingRes.rows[0] || null;

        if (existing && (existing.payment_status === 'PAID' || existing.is_locked || existing.receipt_no)) {
            await client.query('ROLLBACK');
            return res.status(403).json({
                success: false,
                code: 'BILL_LOCKED',
                message: `บิลเลขที่ ${existing.receipt_no || existing.bill_no} ชำระเงินและออกใบเสร็จรับเงินแล้ว ถูกล็อกห้ามแก้ไขหรือลบ หากข้อมูลผิดกรุณาใช้ปุ่ม "ยกเลิกเอกสาร" พร้อมระบุเหตุผล`
            });
        }

        const snap = await buildWaterBillSnapshot(client, {
            villageId: village_id,
            meterId: meter_id,
            householdId: household_id,
            memberId: member_id,
            readerAccountId: actorAccountId,
            readerNameInput: recorded_by || 'STAFF'
        });

        const paidAtVal = isPaidNow ? new Date() : null;
        const receiverAccountId = isPaidNow ? snap.snapshot_reader_account_id : null;
        const receiverName = isPaidNow ? snap.snapshot_reader_name : null;

        let savedBill;
        if (existing) {
            const updRes = await client.query(`
                UPDATE water_bills
                SET previous_reading = $1,
                    current_reading = $2,
                    units_used = $3,
                    unit_rate = $4,
                    meter_fee = $5,
                    reader_fee = $6,
                    total_amount = $7,
                    reading_date = $8,
                    due_date = $9,
                    reading_photo_url = COALESCE($10, reading_photo_url),
                    visit_status = $11,
                    payment_status = $12,
                    payment_method = $13,
                    slip_url = COALESCE($14, slip_url),
                    note = $15,
                    recorded_by = $16,
                    document_stage = $17,
                    is_locked = $18,
                    paid_at = $19,
                    receipt_issued_at = $20,
                    snapshot_village_name = COALESCE(snapshot_village_name, $21),
                    snapshot_village_address = COALESCE(snapshot_village_address, $22),
                    snapshot_headman_name = COALESCE(snapshot_headman_name, $23),
                    snapshot_president_name = COALESCE(snapshot_president_name, $24),
                    snapshot_treasurer_name = COALESCE(snapshot_treasurer_name, $25),
                    snapshot_reader_account_id = COALESCE($26::uuid, snapshot_reader_account_id),
                    snapshot_reader_name = COALESCE($27, snapshot_reader_name),
                    snapshot_receiver_account_id = COALESCE($28::uuid, snapshot_receiver_account_id),
                    snapshot_receiver_name = COALESCE($29, snapshot_receiver_name),
                    snapshot_customer_name = COALESCE(snapshot_customer_name, $30),
                    snapshot_house_no = COALESCE(snapshot_house_no, $31),
                    snapshot_meter_no = COALESCE(snapshot_meter_no, $32),
                    updated_at = CURRENT_TIMESTAMP
                WHERE bill_id = $33
                RETURNING *
            `, [
                prevNum, currNum, unitsUsed, rate, fee, rFee, totalAmount,
                reading_date || null, due_date || null, reading_photo_url || null,
                visit_status || 'NORMAL', finalPaymentStatus, finalMethod,
                slip_url || null, note || null, recorded_by || 'STAFF',
                docStage, isPaidNow, paidAtVal, paidAtVal,
                snap.snapshot_village_name, snap.snapshot_village_address,
                snap.snapshot_headman_name, snap.snapshot_president_name, snap.snapshot_treasurer_name,
                snap.snapshot_reader_account_id, snap.snapshot_reader_name,
                receiverAccountId, receiverName,
                snap.snapshot_customer_name, snap.snapshot_house_no, snap.snapshot_meter_no,
                existing.bill_id
            ]);
            savedBill = updRes.rows[0];
        } else {
            const voidCntRes = await client.query(
                `SELECT COUNT(*)::int AS cnt FROM water_bills WHERE meter_id = $1 AND billing_month = $2`,
                [Number(meter_id), billing_month]
            );
            const revNum = voidCntRes.rows[0].cnt;
            const baseBillNo = `WB-${String(billing_month).replace('-', '')}-${String(meter_id).padStart(4, '0')}`;
            const billNo = revNum > 0 ? `${baseBillNo}-R${revNum + 1}` : baseBillNo;

            const insRes = await client.query(`
                INSERT INTO water_bills (
                    bill_no, village_id, meter_id, household_id, member_id, billing_month,
                    previous_reading, current_reading, units_used, unit_rate, meter_fee, reader_fee, total_amount,
                    reading_date, due_date, reading_photo_url, visit_status, payment_status, payment_method,
                    slip_url, note, recorded_by,
                    document_stage, is_locked, is_voided,
                    paid_at, receipt_issued_at,
                    snapshot_village_name, snapshot_village_address,
                    snapshot_headman_name, snapshot_president_name, snapshot_treasurer_name,
                    snapshot_reader_account_id, snapshot_reader_name,
                    snapshot_receiver_account_id, snapshot_receiver_name,
                    snapshot_customer_name, snapshot_house_no, snapshot_meter_no
                ) VALUES (
                    $1, $2, $3, $4, $5, $6,
                    $7, $8, $9, $10, $11, $12, $13,
                    $14, $15, $16, $17, $18, $19,
                    $20, $21, $22,
                    $23, $24, false,
                    $25, $26,
                    $27, $28,
                    $29, $30, $31,
                    $32::uuid, $33,
                    $34::uuid, $35,
                    $36, $37, $38
                )
                RETURNING *
            `, [
                billNo, String(village_id), Number(meter_id), String(household_id), String(member_id), billing_month,
                prevNum, currNum, unitsUsed, rate, fee, rFee, totalAmount,
                reading_date || null, due_date || null, reading_photo_url || null,
                visit_status || 'NORMAL', finalPaymentStatus, finalMethod,
                slip_url || null, note || null, recorded_by || 'STAFF',
                docStage, isPaidNow,
                paidAtVal, paidAtVal,
                snap.snapshot_village_name, snap.snapshot_village_address,
                snap.snapshot_headman_name, snap.snapshot_president_name, snap.snapshot_treasurer_name,
                snap.snapshot_reader_account_id, snap.snapshot_reader_name,
                receiverAccountId, receiverName,
                snap.snapshot_customer_name, snap.snapshot_house_no, snap.snapshot_meter_no
            ]);
            savedBill = insRes.rows[0];
        }

        if (isPaidNow && !savedBill.receipt_no) {
            const receiptNo = `REC-${String(billing_month).replace('-', '')}-${String(savedBill.bill_id).padStart(4, '0')}`;
            const recUpd = await client.query(
                `UPDATE water_bills SET receipt_no = $1, receipt_issued_at = COALESCE(receipt_issued_at, CURRENT_TIMESTAMP), document_stage = 'RECEIPT', is_locked = true WHERE bill_id = $2 RETURNING *`,
                [receiptNo, savedBill.bill_id]
            );
            savedBill = recUpd.rows[0];
        }

        const meterPayStatus = await recalcMeterPaymentStatus(client, meter_id);
        await client.query(
            `UPDATE water_meters SET last_meter_reading = $1, updated_at = CURRENT_TIMESTAMP WHERE meter_id = $2`,
            [currNum, Number(meter_id)]
        );

        await client.query(`
            INSERT INTO water_meter_status_logs (meter_id, meter_status, payment_status, note, changed_by)
            VALUES ($1, 'ACTIVE', $2, $3, $4)
        `, [
            Number(meter_id),
            meterPayStatus,
            isPaidNow
                ? `จดมิเตอร์และออกใบเสร็จรับเงิน ${savedBill.receipt_no} (${prevNum}→${currNum} = ${unitsUsed} หน่วย, รวม ${totalAmount} บ.)`
                : `จดมิเตอร์และออกใบแจ้งหนี้ ${savedBill.bill_no} (${prevNum}→${currNum} = ${unitsUsed} หน่วย, รวม ${totalAmount} บ., รอชำระ)`,
            recorded_by || 'STAFF'
        ]);

        await client.query('COMMIT');
        res.json({
            success: true,
            message: isPaidNow
                ? `รับชำระและออกใบเสร็จรับเงินเลขที่ ${savedBill.receipt_no} เรียบร้อยแล้ว`
                : `ออกใบแจ้งหนี้เลขที่ ${savedBill.bill_no} เรียบร้อยแล้ว (รอชำระเงิน)`,
            data: savedBill
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Save Water Bill Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 10.1 ลบใบแจ้งหนี้ (อนุญาตเฉพาะใบแจ้งหนี้ที่ยังไม่ชำระเท่านั้น — ใบเสร็จรับเงินห้ามลบเด็ดขาด!)
app.delete('/api/water/bills/:billId', async (req, res) => {
    const { billId } = req.params;
    const decoded = verifyRequestJwt(req);
    const actorAccountId = decoded?.account_id || req.headers['x-account-id'] || null;

    const client = await pgPool.connect();
    try {
        const secCheck = await resolveUserSecurityContext(client, actorAccountId);
        if (!secCheck.ok) {
            return res.status(401).json({ success: false, message: secCheck.reason || 'กรุณาเข้าสู่ระบบใหม่' });
        }
        const ctx = secCheck.context;
        const canDeleteInvoice =
            ctx.is_super_admin ||
            ctx.role_templates.some((r) => ['VILLAGE_HEADMAN', 'VILLAGE_ADMIN', 'WATER_PRESIDENT', 'WATER_TREASURER', 'WATER_READER'].includes(r));

        if (!canDeleteInvoice) {
            return res.status(403).json({ success: false, message: 'คุณไม่มีสิทธิ์ลบใบแจ้งหนี้' });
        }

        await client.query('BEGIN');
        const curRes = await client.query(`SELECT * FROM water_bills WHERE bill_id = $1 LIMIT 1`, [billId]);
        if (curRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบเอกสารบิลนี้' });
        }
        const bill = curRes.rows[0];

        if (!ctx.is_super_admin && String(bill.village_id) !== String(ctx.village_id)) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'ไม่อนุญาตให้ลบข้อมูลข้ามหมู่บ้าน' });
        }

        // 🔒 กติกาห้ามลบเด็ดขาดสำหรับบิลที่ชำระแล้ว / มีใบเสร็จ / ถูกล็อก / ถูกยกเลิกแล้ว
        if (bill.payment_status === 'PAID' || bill.receipt_no || bill.is_locked || bill.is_voided) {
            await client.query('ROLLBACK');
            return res.status(403).json({
                success: false,
                code: 'DELETE_FORBIDDEN_LOCKED',
                message: 'ห้ามลบบิลหรือใบเสร็จรับเงินที่ชำระเงินแล้ว (ถูกล็อกทางบัญชี) กรุณาใช้ปุ่ม "ยกเลิกเอกสาร" พร้อมระบุเหตุผลแทน'
            });
        }

        await client.query(`DELETE FROM water_bills WHERE bill_id = $1`, [billId]);
        await recalcMeterPaymentStatus(client, bill.meter_id);

        await client.query(`
            INSERT INTO water_meter_status_logs (meter_id, meter_status, payment_status, note, changed_by)
            VALUES ($1, 'ACTIVE', 'OVERDUE', $2, $3)
        `, [bill.meter_id, `ลบใบแจ้งหนี้ที่ยังไม่ชำระ ${bill.bill_no}`, ctx.full_name]);

        await client.query('COMMIT');
        res.json({ success: true, message: `ลบใบแจ้งหนี้ ${bill.bill_no} เรียบร้อยแล้ว` });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Delete Water Bill Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 10.2 ยกเลิกเอกสารพร้อมเหตุผล (Void) แทนการลบ -> เก็บประวัติถาวรในรายงาน (ต้องยืนยัน PIN ผู้ใหญ่บ้านหากเป็นใบเสร็จที่ชำระแล้ว)
app.post('/api/water/bills/:billId/void', async (req, res) => {
    const { billId } = req.params;
    const { void_reason, pin_code } = req.body;
    const decoded = verifyRequestJwt(req);
    const actorAccountId = decoded?.account_id || req.headers['x-account-id'] || null;

    if (!void_reason || String(void_reason).trim().length < 3) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุเหตุผลในการยกเลิกเอกสารให้ชัดเจน' });
    }

    const client = await pgPool.connect();
    try {
        const secCheck = await resolveUserSecurityContext(client, actorAccountId);
        if (!secCheck.ok) {
            return res.status(401).json({ success: false, message: secCheck.reason || 'กรุณาเข้าสู่ระบบใหม่' });
        }
        const ctx = secCheck.context;
        const canVoid =
            ctx.is_super_admin ||
            ctx.role_templates.some((r) => ['VILLAGE_HEADMAN', 'WATER_PRESIDENT', 'WATER_TREASURER'].includes(r));

        if (!canVoid) {
            return res.status(403).json({
                success: false,
                message: 'เฉพาะผู้ใหญ่บ้าน ประธานประปา หรือเหรัญญิก เท่านั้นที่สามารถยกเลิกเอกสารใบเสร็จได้'
            });
        }

        await client.query('BEGIN');
        const curRes = await client.query(`SELECT * FROM water_bills WHERE bill_id = $1 LIMIT 1`, [billId]);
        if (curRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบเอกสารบิลนี้' });
        }
        const bill = curRes.rows[0];

        if (!ctx.is_super_admin && String(bill.village_id) !== String(ctx.village_id)) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'ไม่อนุญาตให้ยกเลิกเอกสารข้ามหมู่บ้าน' });
        }
        if (bill.is_voided) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'เอกสารนี้ถูกยกเลิกไปแล้ว' });
        }

        // หากเป็นใบเสร็จที่ชำระเงินแล้ว ต้องยืนยันด้วยรหัส PIN ผู้ใหญ่บ้านเสมอ (ยกเว้น Super Admin)
        if ((bill.payment_status === 'PAID' || bill.receipt_no) && !ctx.is_super_admin) {
            const pinOk = await verifyVillageHeadmanPin(client, bill.village_id, pin_code);
            if (!pinOk) {
                await client.query('ROLLBACK');
                return res.status(403).json({ success: false, message: 'รหัส PIN อนุมัติของผู้ใหญ่บ้านไม่ถูกต้อง' });
            }
        }

        const voidRes = await client.query(`
            UPDATE water_bills
            SET is_voided = true,
                document_stage = 'VOIDED',
                is_locked = true,
                voided_at = CURRENT_TIMESTAMP,
                voided_by = $1::uuid,
                voided_by_name = $2,
                void_reason = $3,
                updated_at = CURRENT_TIMESTAMP
            WHERE bill_id = $4
            RETURNING *
        `, [ctx.account_id, ctx.full_name, String(void_reason).trim(), billId]);

        const meterPayStatus = await recalcMeterPaymentStatus(client, bill.meter_id);

        await client.query(`
            INSERT INTO water_meter_status_logs (meter_id, meter_status, payment_status, note, changed_by)
            VALUES ($1, 'ACTIVE', $2, $3, $4)
        `, [
            bill.meter_id,
            meterPayStatus,
            `ยกเลิกเอกสาร ${bill.receipt_no || bill.bill_no} (เหตุผล: ${String(void_reason).trim()})`,
            ctx.full_name
        ]);

        await client.query(`
            INSERT INTO sys_approval_logs (
                village_id, target_type, target_id, target_account_id,
                action_type, old_status, new_status, approved_by, note
            ) VALUES ($1::uuid, 'WATER_BILL', $2, NULL, 'VOID', $3, 'VOIDED', $4::uuid, $5)
        `, [
            bill.village_id,
            String(bill.bill_id),
            bill.document_stage || bill.payment_status,
            ctx.account_id,
            `ยกเลิกเอกสาร ${bill.receipt_no || bill.bill_no} เหตุผล: ${String(void_reason).trim()}`
        ]).catch(() => {});

        await client.query('COMMIT');
        res.json({
            success: true,
            message: `ยกเลิกเอกสาร ${bill.receipt_no || bill.bill_no} แล้ว (เก็บหลักฐานไว้ในรายงานถาวรและสามารถจดออกใบแจ้งหนี้ใหม่ได้)`,
            data: voidRes.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Void Water Bill Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 11. ดึงบิลค่าน้ำสำหรับเจ้าของบ้าน (ส่งชื่อผู้ใช้น้ำ + เบอร์โทร + Snapshot ครบถ้วน)
app.get('/api/water/my-bills/:accountId', async (req, res) => {
    const decoded = verifyRequestJwt(req);
    const accountId = decoded?.account_id || req.params.accountId;

    try {
        const userRes = await pgPool.query(`
            SELECT ua.account_id, ua.village_id, ua.username_phone, to_jsonb(up) AS up_json
            FROM user_accounts ua
            LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
            WHERE ua.account_id::text = $1::text
            LIMIT 1
        `, [String(accountId)]);

        if (userRes.rows.length === 0) {
            return res.json({ success: true, data: [], settings: null, village_info: null });
        }

        const upJson = userRes.rows[0].up_json || {};
        const cleanCid = String(
            upJson.national_id || upJson.citizen_id || upJson.id_card || upJson.id_card_number || ''
        ).replace(/\D/g, '');

        let householdIds = [];
        if (cleanCid.length === 13) {
            const hmRes = await pgPool.query(`
                SELECT DISTINCT household_id::text AS hid
                FROM household_members
                WHERE REGEXP_REPLACE(COALESCE(citizen_id::text, ''), '[^0-9]', '', 'g') = $1
                  AND status = 'ACTIVE'
            `, [cleanCid]);
            householdIds = hmRes.rows.map((r) => r.hid);
        }

        if (householdIds.length === 0) {
            return res.json({ success: true, data: [], settings: null, village_info: null });
        }

        const billsRes = await pgPool.query(`
            SELECT
                wb.*,
                COALESCE(wb.reader_fee, 0) AS reader_fee,
                COALESCE(wb.document_stage, CASE WHEN wb.payment_status = 'PAID' THEN 'RECEIPT' ELSE 'INVOICE' END) AS document_stage,
                COALESCE(wb.is_locked, wb.payment_status = 'PAID') AS is_locked,
                COALESCE(wb.is_voided, false) AS is_voided,
                wm.meter_code, wm.meter_status,
                to_jsonb(wm) AS wm_json,
                to_jsonb(h) AS h_json,
                hm.first_name, hm.last_name,
                to_jsonb(hm) AS hm_json,
                to_jsonb(up_m) AS up_json,
                ua_m.username_phone AS account_phone,
                v.village_no, v.village_name,
                t.tambon_name_th, am.amphure_name_th, pr.province_name_th
            FROM water_bills wb
            JOIN water_meters wm ON wb.meter_id = wm.meter_id
            LEFT JOIN households h ON wb.household_id::text = h.household_id::text
            LEFT JOIN household_members hm ON wb.member_id::text = hm.member_id::text
            LEFT JOIN LATERAL (
                SELECT p.* FROM user_profiles p
                WHERE COALESCE(hm.citizen_id::text, '') <> ''
                  AND REGEXP_REPLACE(COALESCE(p.citizen_id, ''), '[^0-9]', '', 'g') = REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                LIMIT 1
            ) up_m ON true
            LEFT JOIN LATERAL (
                SELECT a.username_phone FROM user_accounts a
                WHERE a.profile_id = up_m.profile_id
                LIMIT 1
            ) ua_m ON true
            LEFT JOIN villages v ON wb.village_id::text = v.village_id::text
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            WHERE wb.household_id::text = ANY($1::text[])
            ORDER BY wb.billing_month DESC, wb.is_voided ASC, wb.bill_id DESC
        `, [householdIds]);

        const villageId = billsRes.rows[0]?.village_id || userRes.rows[0].village_id;
        let settings = null;
        let villageInfo = null;
        if (villageId) {
            const setRes = await pgPool.query(`SELECT * FROM water_settings WHERE village_id::text = $1::text LIMIT 1`, [String(villageId)]);
            settings = setRes.rows[0] || null;
            villageInfo = typeof getVillageSlipHeader === 'function'
                ? await getVillageSlipHeader(villageId, settings)
                : null;
        }

        const formatted = billsRes.rows.map((r) => {
            const hJson = r.h_json || {};
            const hmj = r.hm_json || {};
            const wmj = r.wm_json || {};
            const upj = r.up_json || {};
            const houseNo = r.snapshot_house_no || hJson.house_no || hJson.house_number || hJson.address_no || '-';
            const vName = r.village_name
                ? (r.village_name.startsWith('บ้าน') ? r.village_name : `บ้าน${r.village_name}`)
                : '';
            const fullName =
                (r.snapshot_customer_name || '').trim() ||
                `${r.first_name || ''} ${r.last_name || ''}`.trim() ||
                `${upj.first_name || ''} ${upj.last_name || ''}`.trim() ||
                '-';
            const resolvedPhone =
                hmj.phone || hmj.phone_number || hmj.tel ||
                wmj.phone || wmj.contact_phone || wmj.phone_number ||
                upj.phone || upj.phone_number || upj.tel ||
                r.account_phone || '';

            return {
                ...r,
                house_no: houseNo,
                meter_code: r.snapshot_meter_no || r.meter_code,
                full_name: fullName,
                phone: resolvedPhone,
                full_address: `บ้านเลขที่ ${houseNo} หมู่ ${r.village_no || '-'} ${vName} ต.${r.tambon_name_th || '-'} อ.${r.amphure_name_th || '-'} จ.${r.province_name_th || '-'}`.trim()
            };
        });

        res.json({ success: true, settings, village_info: villageInfo, data: formatted });
    } catch (err) {
        console.error('Get My Water Bills Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// 🌟 V3.1: ระบบผลัดเปลี่ยนกรรมการ / ส่งมอบงาน (ปรับคนเดิมกลับเป็นประชาชน + เก็บประวัติถาวร)
// =========================================================================
app.post('/api/v3/committee-leaders/handover', async (req, res) => {
    const {
        village_id, approver_account_id, pin_code,
        outgoing_record_id,
        incoming_account_id, incoming_member_id, incoming_citizen_id, incoming_full_name,
        handover_reason, start_date, end_date
    } = req.body;

    if (!isValidUuidV3(village_id) || !isValidUuidV3(approver_account_id) || !outgoing_record_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลส่งมอบงานไม่ครบถ้วน' });
    }
    if (!pin_code) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส PIN อนุมัติของผู้ใหญ่บ้าน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const pinOk = await verifyVillageHeadmanPin(client, village_id, pin_code);
        if (!pinOk) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'รหัส PIN อนุมัติของผู้ใหญ่บ้านไม่ถูกต้อง' });
        }

        const outRes = await client.query(`
            SELECT up.*, cc.committee_name,
                   COALESCE(prof.first_name || ' ' || prof.last_name, hm.first_name || ' ' || hm.last_name, '') AS outgoing_name
            FROM user_positions up
            LEFT JOIN community_committees cc ON up.committee_id = cc.committee_id
            LEFT JOIN user_accounts ua ON up.account_id = ua.account_id
            LEFT JOIN user_profiles prof ON ua.profile_id = prof.profile_id
            LEFT JOIN household_members hm ON up.member_id IS NOT NULL AND hm.member_id::text = up.member_id::text
            WHERE up.id = $1 AND (up.village_id = $2::uuid OR up.village_id IS NULL)
            LIMIT 1
        `, [Number(outgoing_record_id), village_id]);

        if (outRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลตำแหน่งเดิมที่ต้องการส่งมอบ' });
        }
        const outRec = outRes.rows[0];

        // 1. ปิดวาระคนเดิม (ไม่ลบประวัติเก่าในระบบ — แค่ปิด active)
        await client.query(`
            UPDATE user_positions
            SET status = 'REVOKED',
                is_active = false,
                end_date = CURRENT_DATE,
                end_reason = $1
            WHERE id = $2
        `, [handover_reason || 'ส่งมอบงานและผลัดเปลี่ยนกรรมการ', outRec.id]);

        // ปรับสิทธิ์คนเดิมกลับเป็น CITIZEN อัตโนมัติหากไม่มีตำแหน่งอื่น
        const outShift = outRec.account_id
            ? await syncUserAccountRoleFromPositions(client, outRec.account_id)
            : { oldRole: null, newRole: 'CITIZEN' };

        // 2. แต่งตั้งคนใหม่มารับช่วงต่อในตำแหน่งและชุดสิทธิ์เดียวกัน (ถ้ามีการเลือกคนใหม่)
        let newRecord = null;
        let realIncomingAccountId = null;
        const hasIncoming = Boolean(incoming_account_id || incoming_member_id || incoming_citizen_id);

        if (hasIncoming) {
            realIncomingAccountId = await resolveRealUserAccountId(client, {
                accountId: incoming_account_id,
                citizenId: incoming_citizen_id
            });
            const cleanCid = String(incoming_citizen_id || '').replace(/\D/g, '') || null;

            const insRes = await client.query(`
                INSERT INTO user_positions (
                    village_id, committee_id, account_id, member_id, citizen_id,
                    position_id, custom_position_title, role_template_code,
                    scope_type, scope_id, start_date, end_date,
                    responsibilities, parent_id, assigned_by,
                    approved_by, approved_at, approval_note,
                    status, is_active
                ) VALUES (
                    $1::uuid, $2, $3::uuid, $4, $5,
                    $6, $7, $8,
                    'VILLAGE', $1::text, $9, $10,
                    $11, $12, $13::uuid,
                    $13::uuid, CURRENT_TIMESTAMP, $14,
                    'ACTIVE', true
                )
                RETURNING *
            `, [
                village_id,
                outRec.committee_id,
                realIncomingAccountId,
                incoming_member_id ? String(incoming_member_id) : null,
                cleanCid,
                outRec.position_id,
                outRec.custom_position_title,
                outRec.role_template_code,
                start_date || new Date().toISOString().split('T')[0],
                end_date || null,
                outRec.responsibilities || '',
                outRec.parent_id,
                approver_account_id,
                `รับมอบงานต่อจาก ${outRec.outgoing_name?.trim() || 'กรรมการเดิม'}`
            ]);
            newRecord = insRes.rows[0];

            // ย้ายลูกน้องในผังเดิมมาอยู่ใต้คนใหม่
            await client.query(
                `UPDATE user_positions SET parent_id = $1 WHERE parent_id = $2 AND is_active = true`,
                [newRecord.id, outRec.id]
            );

            if (realIncomingAccountId) {
                await syncUserAccountRoleFromPositions(client, realIncomingAccountId);
            }

            // หากเปลี่ยนตัวประธานประปา อัปเดตชื่อประธานสำหรับบิลอนาคต (บิลเก่าที่เก็บ Snapshot แล้วจะไม่เปลี่ยน!)
            if (outRec.role_template_code === 'WATER_PRESIDENT' && incoming_full_name) {
                await client.query(
                    `UPDATE water_settings SET president_name = $1, updated_at = CURRENT_TIMESTAMP WHERE village_id::text = $2::text`,
                    [incoming_full_name.trim(), String(village_id)]
                ).catch(() => {});
            }
        }

        // หาชื่อผู้อนุมัติ
        const apRes = await client.query(`
            SELECT COALESCE(p.first_name || ' ' || p.last_name, a.username_phone) AS full_name
            FROM user_accounts a
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            WHERE a.account_id = $1::uuid LIMIT 1
        `, [approver_account_id]);
        const approverName = apRes.rows[0]?.full_name || 'ผู้ใหญ่บ้าน';

        // 3. บันทึกประวัติส่งมอบงานถาวร (ตารางนี้มี Trigger ล็อกห้ามลบใน DB)
        await client.query(`
            INSERT INTO committee_handover_logs (
                village_id, committee_id, committee_name, position_record_id,
                role_template_code, position_title,
                outgoing_account_id, outgoing_full_name, outgoing_new_role,
                incoming_account_id, incoming_full_name,
                handover_reason, approved_by, approved_by_name
            ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::uuid, $8, $9, $10::uuid, $11, $12, $13::uuid, $14)
        `, [
            village_id,
            outRec.committee_id,
            outRec.committee_name || '',
            outRec.id,
            outRec.role_template_code,
            outRec.custom_position_title || outRec.role_template_code,
            outRec.account_id || null,
            outRec.outgoing_name?.trim() || '-',
            outShift.newRole || 'CITIZEN',
            realIncomingAccountId,
            (incoming_full_name || '').trim() || null,
            handover_reason || 'ครบวาระ / ส่งมอบงานให้กรรมการชุดใหม่',
            approver_account_id,
            approverName
        ]);

        await client.query('COMMIT');
        res.json({
            success: true,
            message: hasIncoming
                ? `ส่งมอบงานเรียบร้อยแล้ว: ปรับ ${outRec.outgoing_name?.trim() || 'คนเดิม'} เป็น ${outShift.newRole} และแต่งตั้ง ${incoming_full_name} รับช่วงต่อทันที (ประวัติและรายงานเก่ายังคงเดิม 100%)`
                : `ปรับสถานะ ${outRec.outgoing_name?.trim() || 'คนเดิม'} กลับเป็นประชาชน (${outShift.newRole}) และบันทึกประวัติส่งมอบงานเรียบร้อยแล้ว`,
            data: { outgoing_new_role: outShift.newRole, incoming_record: newRecord }
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('V3 Committee Handover Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ดึงประวัติการผลัดเปลี่ยนกรรมการและส่งมอบงานของหมู่บ้าน (อ่านอย่างเดียว ห้ามลบ)
app.get('/api/v3/committee-handovers/:villageId', async (req, res) => {
    const { villageId } = req.params;
    if (!isValidUuidV3(villageId)) {
        return res.status(400).json({ success: false, message: 'รหัสหมู่บ้านไม่ถูกต้อง' });
    }
    try {
        const result = await pgPool.query(`
            SELECT * FROM committee_handover_logs
            WHERE village_id = $1::uuid
            ORDER BY handover_at DESC, handover_id DESC
            LIMIT 100
        `, [villageId]);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Committee Handovers Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// =========================================================================
// 🌟 V3: ระบบผังผู้นำชุมชน (80,000 หมู่บ้าน) + อนุมัติด้วย PIN ผู้ใหญ่บ้าน + ปรับสถานะอัตโนมัติ
// =========================================================================

const cryptoV3 = require('crypto');

const isValidUuidV3 = (val) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val || '').trim());

const hashHeadmanPin = (villageId, pin) =>
    cryptoV3.createHash('sha256').update(`banrao_headman_pin::${String(villageId)}::${String(pin || '').trim()}`).digest('hex');

// แมปแม่แบบสิทธิ์กับ position_id มาตรฐานเดิม (เพื่อไม่ให้สร้างแถวซ้ำใน sys_positions)
const CANONICAL_POSITION_ID = {
    SUPER_ADMIN: 999,
    VILLAGE_HEADMAN: 6,
    VILLAGE_ADMIN: 1032,
    WATER_PRESIDENT: 25,
    WATER_TREASURER: 27,
    WATER_READER: 26,
    COMMITTEE_GENERAL: 14,
    PLACE_GOV_HEAD: 11,
    PLACE_BIZ_OWNER: 1018
};

// ลำดับขั้นของ role ใน user_accounts (สูงกว่าชนะ)
const ACCOUNT_ROLE_PRIORITY = {
    CITIZEN: 0,
    PLACE_MANAGER: 1,
    COMMITTEE: 2,
    VILLAGE_ADMIN: 3,
    HEADMAN: 4,
    SUPER_ADMIN: 5
};

// หา account_id จริงใน user_accounts จาก accountId / profileId / citizenId
async function resolveRealUserAccountId(client, { accountId, citizenId }) {
    if (isValidUuidV3(accountId)) {
        const direct = await client.query(
            `SELECT account_id FROM user_accounts WHERE account_id = $1::uuid LIMIT 1`,
            [accountId]
        );
        if (direct.rows.length > 0) return direct.rows[0].account_id;

        // กรณีค่าที่ส่งมาคือ profile_id
        const byProf = await client.query(
            `SELECT account_id FROM user_accounts WHERE profile_id = $1::uuid LIMIT 1`,
            [accountId]
        );
        if (byProf.rows.length > 0) return byProf.rows[0].account_id;
    }

    const cleanCid = String(citizenId || '').replace(/\D/g, '');
    if (cleanCid.length === 13) {
        const byCid = await client.query(`
            SELECT ua.account_id
            FROM user_accounts ua
            JOIN user_profiles up ON ua.profile_id = up.profile_id
            WHERE REGEXP_REPLACE(COALESCE(up.citizen_id, ''), '[^0-9]', '', 'g') = $1
            LIMIT 1
        `, [cleanCid]);
        if (byCid.rows.length > 0) return byCid.rows[0].account_id;
    }

    return null;
}

// คำนวณและอัปเดต user_accounts.role อัตโนมัติจากตำแหน่งที่ได้รับอนุมัติ (ACTIVE) ทั้งหมด
async function syncUserAccountRoleFromPositions(client, accountId) {
    if (!isValidUuidV3(accountId)) return { oldRole: null, newRole: null };

    const accRes = await client.query(
        `SELECT account_id, role, village_id FROM user_accounts WHERE account_id = $1::uuid LIMIT 1`,
        [accountId]
    );
    if (accRes.rows.length === 0) return { oldRole: null, newRole: null };

    const oldRole = String(accRes.rows[0].role || 'CITIZEN').toUpperCase();
    // ไม่ลดระดับ SUPER_ADMIN เด็ดขาด
    if (oldRole === 'SUPER_ADMIN') return { oldRole, newRole: oldRole };

    // เช็กว่าเป็นผู้ใหญ่บ้านประจำหมู่บ้านหรือไม่
    const headRes = await client.query(
        `SELECT village_id FROM villages WHERE headman_account_id = $1::uuid LIMIT 1`,
        [accountId]
    );
    if (headRes.rows.length > 0) {
        if (oldRole !== 'HEADMAN') {
            await client.query(`UPDATE user_accounts SET role = 'HEADMAN' WHERE account_id = $1::uuid`, [accountId]);
        }
        return { oldRole, newRole: 'HEADMAN' };
    }

    // ดึงตำแหน่งทั้งหมดที่ได้รับอนุมัติและยังไม่หมดวาระ
    const posRes = await client.query(`
        SELECT rt.account_role_level
        FROM user_positions up
        JOIN sys_role_templates rt ON up.role_template_code = rt.role_template_code
        WHERE up.account_id = $1::uuid
          AND up.status = 'ACTIVE'
          AND up.is_active = true
          AND (up.end_date IS NULL OR up.end_date >= CURRENT_DATE)
    `, [accountId]);

    let bestRole = 'CITIZEN';
    let bestScore = 0;
    for (const r of posRes.rows) {
        const lvl = String(r.account_role_level || 'CITIZEN').toUpperCase();
        const score = ACCOUNT_ROLE_PRIORITY[lvl] ?? 0;
        if (score > bestScore) {
            bestScore = score;
            bestRole = lvl;
        }
    }

    if (bestRole !== oldRole) {
        await client.query(`UPDATE user_accounts SET role = $1 WHERE account_id = $2::uuid`, [bestRole, accountId]);
    }
    return { oldRole, newRole: bestRole };
}

// ตรวจสอบรหัส PIN ผู้ใหญ่บ้านของหมู่บ้านนั้น (ใช้ตาราง sys_approval_pins)
async function verifyVillageHeadmanPin(client, villageId, inputPin) {
    const cleanPin = String(inputPin || '').trim();
    if (!cleanPin) return false;

    const pinRes = await client.query(`
        SELECT pin_id, pin_hash, pin_code
        FROM sys_approval_pins
        WHERE village_id = $1::uuid
          AND pin_purpose = 'HEADMAN_APPROVAL'
          AND is_active = true
        ORDER BY updated_at DESC
        LIMIT 1
    `, [villageId]);

    if (pinRes.rows.length > 0) {
        const row = pinRes.rows[0];
        if (row.pin_hash && row.pin_hash === hashHeadmanPin(villageId, cleanPin)) return true;
        if (row.pin_code && row.pin_code !== 'HASHED' && String(row.pin_code).trim() === cleanPin) return true;
        return false;
    }

    // Fallback: ตรวจ PIN เดิมของ headman_account_id ที่ยังไม่ได้ระบุ village_id
    const vRes = await client.query(`SELECT headman_account_id FROM villages WHERE village_id = $1::uuid LIMIT 1`, [villageId]);
    const headmanId = vRes.rows[0]?.headman_account_id;
    if (headmanId) {
        const legacyRes = await client.query(`
            SELECT pin_code, pin_hash
            FROM sys_approval_pins
            WHERE account_id = $1::uuid AND is_active = true
            ORDER BY updated_at DESC
            LIMIT 1
        `, [headmanId]);
        if (legacyRes.rows.length > 0) {
            const row = legacyRes.rows[0];
            if (row.pin_hash && row.pin_hash === hashHeadmanPin(villageId, cleanPin)) return true;
            if (row.pin_code && row.pin_code !== 'HASHED' && row.pin_code === cleanPin) return true;
        }
    }

    return false;
}

// 1. ดึงแม่แบบสิทธิ์มาตรฐานสำหรับผูกกับตำแหน่งในผัง (ใช้เหมือนกันทั้ง 80,000 หมู่บ้าน)
app.get('/api/v3/role-templates', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT role_template_code, template_name_th, category, account_role_level, description
            FROM sys_role_templates
            WHERE is_active = true AND role_template_code <> 'SUPER_ADMIN'
            ORDER BY display_order ASC
        `);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Role Templates Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// 2. ดึงรายชื่อคณะทำงานของหมู่บ้าน (สร้างผังเริ่มต้นอัตโนมัติ: ผังผู้นำชุมชน + คณะกรรมการประปาหมู่บ้าน)
app.get('/api/v3/committees/:villageId', async (req, res) => {
    const { villageId } = req.params;
    if (!isValidUuidV3(villageId)) {
        return res.status(400).json({ success: false, message: 'รหัสหมู่บ้านไม่ถูกต้อง' });
    }
    try {
        const fetchCommittees = async () => {
            return await pgPool.query(`
                SELECT
                    cc.*,
                    COALESCE(cnt.pending_count, 0)::int AS pending_count,
                    COALESCE(cnt.active_count, 0)::int AS active_count
                FROM community_committees cc
                LEFT JOIN (
                    SELECT
                        committee_id,
                        COUNT(*) FILTER (WHERE status = 'PENDING_APPROVAL' AND is_active = true) AS pending_count,
                        COUNT(*) FILTER (WHERE status = 'ACTIVE' AND is_active = true) AS active_count
                    FROM user_positions
                    GROUP BY committee_id
                ) cnt ON cnt.committee_id = cc.committee_id
                WHERE cc.village_id = $1::uuid
                  AND COALESCE(cc.is_active, true) = true
                ORDER BY cc.committee_id ASC
            `, [villageId]);
        };

        let result = await fetchCommittees();
        let inserted = false;

        // 1. เช็กว่ามี "ผังผู้นำชุมชน" หรือยัง
        const hasLeader = result.rows.some(
            r => r.committee_type_code === 'COMMUNITY_LEADER' || String(r.committee_name || '').includes('ผู้นำชุมชน')
        );
        if (!hasLeader) {
            await pgPool.query(`
                INSERT INTO community_committees (village_id, committee_name, description, committee_type_code, is_active)
                VALUES ($1::uuid, 'ผังผู้นำชุมชน', 'คณะผู้นำชุมชน ผู้ใหญ่บ้าน และผู้ช่วยผู้ใหญ่บ้าน', 'COMMUNITY_LEADER', true)
            `, [villageId]);
            inserted = true;
        }

        // 2. เช็กว่ามี "คณะกรรมการประปาหมู่บ้าน" หรือยัง
        const hasWater = result.rows.some(
            r => r.committee_type_code === 'WATER_COMMITTEE' || String(r.committee_name || '').includes('ประปา')
        );
        if (!hasWater) {
            await pgPool.query(`
                INSERT INTO community_committees (village_id, committee_name, description, committee_type_code, is_active)
                VALUES ($1::uuid, 'คณะกรรมการประปาหมู่บ้าน', 'คณะกรรมการบริหารจัดการระบบประปาหมู่บ้าน', 'WATER_COMMITTEE', true)
            `, [villageId]);
            inserted = true;
        }

        if (inserted) {
            result = await fetchCommittees();
        }

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('V3 Get Committees Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. สร้างคณะทำงาน / ผังใหม่ (ตั้งชื่ออิสระ + เลือกประเภทงาน)
app.post('/api/v3/committees', async (req, res) => {
    const { village_id, committee_name, description, committee_type_code } = req.body;
    if (!isValidUuidV3(village_id) || !committee_name?.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุหมู่บ้านและชื่อคณะทำงาน' });
    }
    try {
        const result = await pgPool.query(`
            INSERT INTO community_committees (village_id, committee_name, description, committee_type_code, is_active)
            VALUES ($1::uuid, $2, $3, $4, true)
            RETURNING *
        `, [village_id, committee_name.trim(), description || '', committee_type_code || 'CUSTOM']);

        res.json({ success: true, message: 'สร้างผังคณะทำงานใหม่สำเร็จ', data: result.rows[0] });
    } catch (err) {
        console.error('V3 Create Committee Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 4. แก้ไขชื่อ / รายละเอียดผังคณะทำงาน (ล็อกขอบเขตหมู่บ้าน)
app.put('/api/v3/committees/:committeeId', async (req, res) => {
    const { committeeId } = req.params;
    const { village_id, committee_name, description, committee_type_code } = req.body;
    if (!committee_name?.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อคณะทำงาน' });
    }
    try {
        await pgPool.query(`
            UPDATE community_committees
            SET committee_name = $1,
                description = $2,
                committee_type_code = COALESCE($3, committee_type_code)
            WHERE committee_id = $4
              AND ($5::text IS NULL OR village_id::text = $5::text)
        `, [committee_name.trim(), description || '', committee_type_code || null, committeeId, village_id || null]);

        res.json({ success: true, message: 'แก้ไขข้อมูลผังสำเร็จ' });
    } catch (err) {
        console.error('V3 Update Committee Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 5. ลบผังคณะทำงาน (Soft Delete + ถอดถอนตำแหน่งในผัง + คำนวณสิทธิ์ใหม่)
app.delete('/api/v3/committees/:committeeId', async (req, res) => {
    const { committeeId } = req.params;
    const villageId = req.query.village_id || req.body?.village_id || null;
    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const affected = await client.query(
            `SELECT DISTINCT account_id FROM user_positions WHERE committee_id = $1 AND account_id IS NOT NULL`,
            [committeeId]
        );

        await client.query(`
            UPDATE user_positions
            SET status = 'REVOKED', is_active = false, end_date = CURRENT_DATE, end_reason = 'ยุบผังคณะทำงาน'
            WHERE committee_id = $1
        `, [committeeId]);

        await client.query(`
            UPDATE community_committees
            SET is_active = false
            WHERE committee_id = $1
              AND ($2::text IS NULL OR village_id::text = $2::text)
        `, [committeeId, villageId]);

        for (const r of affected.rows) {
            await syncUserAccountRoleFromPositions(client, r.account_id);
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'ลบผังคณะทำงานและปรับสถานะบุคคลที่เกี่ยวข้องเรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('V3 Delete Committee Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// 6. [Admin] ดึงรายการผังคณะทำงาน (กรองตามหมู่บ้าน หรือดึงทั้งหมดเพื่อจัดการใน Banrao-emp)
app.get('/api/v3/admin/committees', async (req, res) => {
    const { village_id, q } = req.query;
    try {
        const params = [];
        const conds = ['c.is_active = true'];

        if (village_id && village_id !== 'ALL') {
            params.push(String(village_id));
            conds.push(`c.village_id::text = $${params.length}`);
        }
        if (q && String(q).trim()) {
            params.push(`%${String(q).trim()}%`);
            conds.push(`(c.committee_name ILIKE $${params.length} OR COALESCE(v.village_name, '') ILIKE $${params.length})`);
        }

        const sql = `
            SELECT
                c.committee_id,
                c.village_id,
                c.committee_name,
                c.description,
                c.committee_type_code,
                c.is_active,
                COALESCE(v.village_name, '') AS village_name
            FROM community_committees c
            LEFT JOIN villages v ON v.village_id::text = c.village_id::text
            WHERE ${conds.join(' AND ')}
            ORDER BY
                CASE WHEN c.committee_name = 'ผังผู้นำชุมชน' THEN 0 ELSE 1 END,
                v.village_name ASC NULLS LAST,
                c.committee_name ASC
        `;
        const result = await pgPool.query(sql, params);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('V3 Admin List Committees Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 7. [Admin] ดึงรายชื่อหมู่บ้าน + พื้นที่ (ต./อ./จ.) + ผังคณะทำงาน (รองรับ 80,000 หมู่บ้าน)
app.get('/api/v3/admin/villages-committees', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const onlyRegistered = req.query.only_registered !== 'false'; // ค่าเริ่มต้น: แสดงเฉพาะหมู่บ้านที่ลงทะเบียนแล้ว
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(5, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;

    try {
        // 1) นับยอดหมู่บ้านทั้งหมด และยอดหมู่บ้านที่ลงทะเบียนแล้ว
        const statsRes = await pgPool.query(`
            SELECT
                COUNT(*)::int AS total_all,
                COUNT(*) FILTER (
                    WHERE headman_account_id IS NOT NULL
                       OR registered_at IS NOT NULL
                       OR is_approved_by_admin = true
                )::int AS total_registered
            FROM villages
        `);
        const totalAllVillages = statsRes.rows[0]?.total_all || 0;
        const totalRegisteredVillages = statsRes.rows[0]?.total_registered || 0;

        // 2) สร้างเงื่อนไขค้นหาและกรอง
        const params = [];
        const conds = [];

        if (onlyRegistered) {
            conds.push(`(v.headman_account_id IS NOT NULL OR v.registered_at IS NOT NULL OR v.is_approved_by_admin = true)`);
        }

        if (q) {
            params.push(`%${q}%`);
            const pIdx = `$${params.length}`;
            conds.push(`(
                COALESCE(v.village_name, '') ILIKE ${pIdx}
                OR COALESCE(v.village_no, '') ILIKE ${pIdx}
                OR COALESCE(t.tambon_name_th, '') ILIKE ${pIdx}
                OR COALESCE(a.amphure_name_th, '') ILIKE ${pIdx}
                OR COALESCE(p.province_name_th, '') ILIKE ${pIdx}
                OR EXISTS (
                    SELECT 1 FROM community_committees cc
                    WHERE cc.village_id = v.village_id
                      AND COALESCE(cc.is_active, true) = true
                      AND cc.committee_name ILIKE ${pIdx}
                )
            )`);
        }

        const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';

        // 3) นับจำนวนที่ตรงกับเงื่อนไข
        const matchedRes = await pgPool.query(
            `
            SELECT COUNT(*)::int AS total
            FROM villages v
            LEFT JOIN sys_tambons t ON t.tambon_id = v.tambon_id
            LEFT JOIN sys_amphures a ON a.amphure_id = t.amphure_id
            LEFT JOIN sys_provinces p ON p.province_id = a.province_id
            ${whereSql}
            `,
            params
        );
        const totalMatched = matchedRes.rows[0]?.total || 0;

        // 4) ดึงเฉพาะหน้าปัจจุบัน (ทีละ 20 หมู่บ้าน) พร้อมรายการผัง
        const limitIdx = params.length + 1;
        const offsetIdx = params.length + 2;

        const rowsRes = await pgPool.query(
            `
            WITH paged_villages AS (
                SELECT
                    v.village_id::text AS village_id,
                    COALESCE(v.village_name, '') AS village_name,
                    COALESCE(v.village_no, '') AS moo,
                    COALESCE(t.tambon_name_th, '') AS subdistrict,
                    COALESCE(a.amphure_name_th, '') AS district,
                    COALESCE(p.province_name_th, '') AS province,
                    (v.headman_account_id IS NOT NULL OR v.registered_at IS NOT NULL OR v.is_approved_by_admin = true) AS is_registered
                FROM villages v
                LEFT JOIN sys_tambons t ON t.tambon_id = v.tambon_id
                LEFT JOIN sys_amphures a ON a.amphure_id = t.amphure_id
                LEFT JOIN sys_provinces p ON p.province_id = a.province_id
                ${whereSql}
                ORDER BY
                    (v.headman_account_id IS NOT NULL OR v.registered_at IS NOT NULL OR v.is_approved_by_admin = true) DESC,
                    p.province_name_th ASC NULLS LAST,
                    a.amphure_name_th ASC NULLS LAST,
                    t.tambon_name_th ASC NULLS LAST,
                    v.village_name ASC
                LIMIT $${limitIdx} OFFSET $${offsetIdx}
            )
            SELECT
                pv.*,
                COALESCE(c_agg.committee_count, 0)::int AS committee_count,
                COALESCE(c_agg.committees, '[]'::json) AS committees
            FROM paged_villages pv
            LEFT JOIN LATERAL (
                SELECT
                    COUNT(*)::int AS committee_count,
                    json_agg(
                        json_build_object(
                            'committee_id', cc.committee_id,
                            'village_id', cc.village_id,
                            'committee_name', cc.committee_name,
                            'committee_type_code', COALESCE(cc.committee_type_code, 'CUSTOM'),
                            'description', COALESCE(cc.description, ''),
                            'active_count', COALESCE(up_cnt.active_count, 0)
                        )
                        ORDER BY
                            CASE WHEN cc.committee_name IN ('ผังผู้นำชุมชน', 'ผู้ใหญ่บ้าน') THEN 0 ELSE 1 END,
                            cc.committee_id ASC
                    ) AS committees
                FROM community_committees cc
                LEFT JOIN (
                    SELECT committee_id, COUNT(*)::int AS active_count
                    FROM user_positions
                    WHERE status = 'ACTIVE' AND is_active = true
                    GROUP BY committee_id
                ) up_cnt ON up_cnt.committee_id = cc.committee_id
                WHERE cc.village_id::text = pv.village_id
                  AND COALESCE(cc.is_active, true) = true
            ) c_agg ON true
            `,
            [...params, limit, offset]
        );

        res.json({
            success: true,
            total_all_villages: totalAllVillages,
            total_registered_villages: totalRegisteredVillages,
            total_matched: totalMatched,
            page,
            limit,
            total_pages: Math.max(1, Math.ceil(totalMatched / limit)),
            data: rowsRes.rows,
        });
    } catch (err) {
        console.error('V3 Admin Villages-Committees Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 7. [Admin] สร้างผังใหม่ให้ "ทุกหมู่บ้านที่เปิดใช้งาน" พร้อมกัน (หรือเฉพาะหมู่บ้านที่ระบุ)
app.post('/api/v3/admin/committees/bulk', async (req, res) => {
    const { scope, village_id, committee_name, description, committee_type_code } = req.body;
    if (!committee_name?.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อผังคณะทำงาน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        let targetVillages = [];

        if (scope === 'VILLAGE' && isValidUuidV3(village_id)) {
            targetVillages = [{ village_id }];
        } else {
            const vRes = await client.query(`SELECT village_id FROM villages WHERE village_id IS NOT NULL`);
            targetVillages = vRes.rows;
        }

        let createdCount = 0;
        for (const row of targetVillages) {
            const exists = await client.query(
                `SELECT 1 FROM community_committees
                 WHERE village_id = $1::uuid
                   AND LOWER(TRIM(committee_name)) = LOWER(TRIM($2))
                   AND is_active = true
                 LIMIT 1`,
                [row.village_id, committee_name.trim()]
            );
            if (exists.rowCount === 0) {
                await client.query(
                    `INSERT INTO community_committees (village_id, committee_name, description, committee_type_code, is_active)
                     VALUES ($1::uuid, $2, $3, $4, true)`,
                    [row.village_id, committee_name.trim(), description || '', committee_type_code || 'CUSTOM']
                );
                createdCount += 1;
            }
        }

        await client.query('COMMIT');
        res.json({
            success: true,
            message: `เพิ่มผัง "${committee_name.trim()}" สำเร็จ ${createdCount} หมู่บ้าน`,
            created_count: createdCount
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('V3 Bulk Create Committee Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// 6. ดึงรายชื่อบุคคลในผัง (เชื่อมรูปโปรไฟล์จริง + สถานะบัญชีแอป รองรับทั้งข้อมูลเก่าและใหม่ 100%)
app.get('/api/v3/committees/:committeeId/leaders', async (req, res) => {
    const { committeeId } = req.params;
    const villageId = req.query.village_id && isValidUuidV3(req.query.village_id) ? req.query.village_id : null;
    try {
        const result = await pgPool.query(`
            SELECT
                up.id,
                up.id AS position_record_id,
                up.committee_id,
                up.village_id,
                up.parent_id,
                COALESCE(ua.account_id, up.account_id) AS account_id,
                COALESCE(up.member_id, hm.member_id::text) AS member_id,
                COALESCE(NULLIF(up.citizen_id, ''), prof.citizen_id, hm.citizen_id::text) AS citizen_id,
                up.position_id,
                COALESCE(NULLIF(up.custom_position_title, ''), sp.position_name, 'ตำแหน่งใหม่') AS role_name,
                COALESCE(up.role_template_code, sp.role_template_code, 'COMMITTEE_GENERAL') AS role_template_code,
                rt.template_name_th,
                rt.account_role_level,
                up.status,
                up.is_active,
                up.start_date,
                up.end_date,
                up.responsibilities,
                up.approved_by,
                up.approved_at,
                up.approval_note,
                COALESCE(prof.first_name, hm.first_name, '') AS first_name,
                COALESCE(prof.last_name, hm.last_name, '') AS last_name,
                COALESCE(prof.dob::text, hm.m_json->>'dob', hm.m_json->>'birth_date', hm.m_json->>'date_of_birth') AS dob,
                (ua.account_id IS NOT NULL) AS has_app_account,
                ua.role AS current_account_role,
                ua.is_active AS account_is_active,
                COALESCE(
                    NULLIF(media.image_url, ''),
                    NULLIF(hm.m_json->>'image_url', ''),
                    NULLIF(hm.m_json->>'photo_url', ''),
                    NULLIF(hm.m_json->>'profile_image', ''),
                    '/profile-img.jpg'
                ) AS user_image,
                COALESCE(ap_prof.first_name || ' ' || ap_prof.last_name, '') AS approver_name
            FROM user_positions up
            LEFT JOIN sys_positions sp ON up.position_id = sp.position_id
            LEFT JOIN sys_role_templates rt ON COALESCE(up.role_template_code, sp.role_template_code) = rt.role_template_code
            -- 1. หาในทะเบียนลูกบ้าน (household_members) ก่อน เพื่อดึง citizen_id ของข้อมูลเดิม
            LEFT JOIN LATERAL (
                SELECT m.member_id, m.first_name, m.last_name, m.citizen_id, to_jsonb(m) AS m_json
                FROM household_members m
                WHERE (up.member_id IS NOT NULL AND m.member_id::text = up.member_id::text)
                   OR (up.account_id IS NOT NULL AND m.member_id::text = up.account_id::text)
                   OR (
                        COALESCE(up.citizen_id, '') <> ''
                        AND REGEXP_REPLACE(COALESCE(m.citizen_id::text, ''), '[^0-9]', '', 'g') = REGEXP_REPLACE(up.citizen_id, '[^0-9]', '', 'g')
                   )
                LIMIT 1
            ) hm ON true
            -- 2. เช็กกรณี up.account_id เป็น user_accounts.account_id โดยตรง
            LEFT JOIN user_accounts ua_direct ON up.account_id = ua_direct.account_id
            -- 3. หา user_profiles จาก ua_direct / profile_id / citizen_id ของทั้ง up และ hm
            LEFT JOIN LATERAL (
                SELECT p.profile_id, p.first_name, p.last_name, p.dob, p.citizen_id
                FROM user_profiles p
                WHERE (ua_direct.profile_id IS NOT NULL AND p.profile_id = ua_direct.profile_id)
                   OR (up.account_id IS NOT NULL AND p.profile_id = up.account_id)
                   OR (
                        COALESCE(NULLIF(up.citizen_id, ''), hm.citizen_id::text, '') <> ''
                        AND REGEXP_REPLACE(COALESCE(p.citizen_id, ''), '[^0-9]', '', 'g') = REGEXP_REPLACE(COALESCE(NULLIF(up.citizen_id, ''), hm.citizen_id::text, ''), '[^0-9]', '', 'g')
                   )
                LIMIT 1
            ) prof ON true
            -- 4. หาบัญชี Login จริง (user_accounts) เพื่อดึงสถานะและสิทธิ์
            LEFT JOIN LATERAL (
                SELECT a.account_id, a.role, a.is_active
                FROM user_accounts a
                WHERE (ua_direct.account_id IS NOT NULL AND a.account_id = ua_direct.account_id)
                   OR (prof.profile_id IS NOT NULL AND a.profile_id = prof.profile_id)
                LIMIT 1
            ) ua ON true
            -- 5. ดึงรูปโปรไฟล์จริงจาก citizen_profiles_media
            LEFT JOIN LATERAL (
                SELECT cpm.image_url
                FROM citizen_profiles_media cpm
                WHERE cpm.profile_id = prof.profile_id AND cpm.is_active = true
                LIMIT 1
            ) media ON true
            LEFT JOIN user_accounts ap_ua ON up.approved_by = ap_ua.account_id
            LEFT JOIN user_profiles ap_prof ON ap_ua.profile_id = ap_prof.profile_id
            WHERE up.committee_id = $1
              AND up.is_active = true
              AND up.status IN ('PENDING_APPROVAL', 'ACTIVE')
              AND ($2::text IS NULL OR up.village_id IS NULL OR up.village_id::text = $2::text)
            ORDER BY up.id ASC
        `, [Number(committeeId), villageId]);

        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('V3 Get Committee Leaders Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 7. ค้นหาลูกบ้านด้วยเลขบัตร 13 หลัก (กั้นเขตเฉพาะหมู่บ้านของตัวเอง 100%)
app.get('/api/v3/search-citizen/:villageId/:citizenId', async (req, res) => {
    const { villageId, citizenId } = req.params;
    const cleanCid = String(citizenId || '').replace(/\D/g, '');
    if (!isValidUuidV3(villageId) || cleanCid.length !== 13) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกเลขบัตรประชาชนให้ครบ 13 หลัก' });
    }

    try {
        const hmRes = await pgPool.query(`
            SELECT
                hm.member_id::text AS member_id,
                hm.first_name,
                hm.last_name,
                COALESCE(up.dob::text, to_jsonb(hm)->>'dob', to_jsonb(hm)->>'birth_date', to_jsonb(hm)->>'date_of_birth') AS dob,
                hm.citizen_id,
                hm.status AS member_status,
                v.village_name,
                v.village_no,
                t.tambon_name_th,
                am.amphure_name_th,
                pr.province_name_th,
                ua.account_id AS user_account_id,
                ua.role AS current_role,
                ua.is_active AS account_is_active,
                COALESCE(cpm.image_url, '/profile-img.jpg') AS user_image
            FROM household_members hm
            JOIN households h ON hm.household_id::text = h.household_id::text
            LEFT JOIN villages v ON h.village_id = v.village_id
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            LEFT JOIN user_profiles up ON REGEXP_REPLACE(COALESCE(up.citizen_id, ''), '[^0-9]', '', 'g') = $2
            LEFT JOIN user_accounts ua ON ua.profile_id = up.profile_id AND ua.village_id = $1::uuid
            LEFT JOIN LATERAL (
                SELECT image_url FROM citizen_profiles_media
                WHERE profile_id = up.profile_id AND is_active = true
                LIMIT 1
            ) cpm ON true
            WHERE h.village_id = $1::uuid
              AND hm.status = 'ACTIVE'
              AND REGEXP_REPLACE(COALESCE(hm.citizen_id::text, ''), '[^0-9]', '', 'g') = $2
            LIMIT 1
        `, [villageId, cleanCid]);

        if (hmRes.rows.length > 0) {
            const r = hmRes.rows[0];
            return res.json({
                success: true,
                data: {
                    ...r,
                    citizen_id: cleanCid,
                    account_id: r.user_account_id || null,
                    has_app_account: Boolean(r.user_account_id)
                }
            });
        }

        const accRes = await pgPool.query(`
            SELECT
                ua.account_id AS user_account_id,
                ua.role AS current_role,
                ua.is_active AS account_is_active,
                up.first_name,
                up.last_name,
                up.dob,
                up.citizen_id,
                v.village_name,
                v.village_no,
                t.tambon_name_th,
                am.amphure_name_th,
                pr.province_name_th,
                COALESCE(cpm.image_url, '/profile-img.jpg') AS user_image
            FROM user_accounts ua
            JOIN user_profiles up ON ua.profile_id = up.profile_id
            LEFT JOIN villages v ON ua.village_id = v.village_id
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            LEFT JOIN LATERAL (
                SELECT image_url FROM citizen_profiles_media
                WHERE profile_id = up.profile_id AND is_active = true
                LIMIT 1
            ) cpm ON true
            WHERE ua.village_id = $1::uuid
              AND ua.is_active = true
              AND REGEXP_REPLACE(COALESCE(up.citizen_id, ''), '[^0-9]', '', 'g') = $2
            LIMIT 1
        `, [villageId, cleanCid]);

        if (accRes.rows.length > 0) {
            const r = accRes.rows[0];
            return res.json({
                success: true,
                data: {
                    ...r,
                    member_id: null,
                    citizen_id: cleanCid,
                    account_id: r.user_account_id,
                    has_app_account: true
                }
            });
        }

        res.json({ success: false, message: 'ไม่พบข้อมูลลูกบ้านเลขบัตรนี้ในหมู่บ้านของคุณ (ห้ามดึงบุคคลข้ามหมู่บ้าน)' });
    } catch (err) {
        console.error('V3 Search Citizen Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 8. เพิ่มบุคลากรลงผัง (สถานะเริ่มต้น = PENDING_APPROVAL รอผู้ใหญ่บ้านอนุมัติด้วย PIN)
app.post('/api/v3/committee-leaders', async (req, res) => {
    const {
        village_id, committee_id, custom_position_title, role_template_code,
        account_id, member_id, citizen_id, start_date, end_date,
        responsibilities, parent_id, assigned_by
    } = req.body;

    if (!isValidUuidV3(village_id) || !committee_id || !custom_position_title?.trim() || !role_template_code) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อตำแหน่งและเลือกชุดสิทธิ์ระบบให้ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        const realAccountId = await resolveRealUserAccountId(client, { accountId: account_id, citizenId: citizen_id });
        const canonicalPosId = CANONICAL_POSITION_ID[role_template_code] || 14;
        const cleanCid = String(citizen_id || '').replace(/\D/g, '') || null;

        const insertRes = await client.query(`
            INSERT INTO user_positions (
                village_id, committee_id, account_id, member_id, citizen_id,
                position_id, custom_position_title, role_template_code,
                scope_type, scope_id, start_date, end_date,
                responsibilities, parent_id, assigned_by,
                status, is_active
            ) VALUES (
                $1::uuid, $2, $3::uuid, $4, $5,
                $6, $7, $8,
                'VILLAGE', $1::text, $9, $10,
                $11, $12, $13::uuid,
                'PENDING_APPROVAL', true
            )
            RETURNING *
        `, [
            village_id,
            Number(committee_id),
            realAccountId,
            member_id ? String(member_id) : null,
            cleanCid,
            canonicalPosId,
            custom_position_title.trim(),
            role_template_code,
            start_date || new Date().toISOString().split('T')[0],
            end_date || null,
            responsibilities || '',
            parent_id ? Number(parent_id) : null,
            isValidUuidV3(assigned_by) ? assigned_by : null
        ]);

        res.json({
            success: true,
            message: 'เพิ่มบุคลากรลงผังแล้ว (สถานะ: รอผู้ใหญ่บ้านอนุมัติด้วยรหัส PIN)',
            data: insertRes.rows[0]
        });
    } catch (err) {
        console.error('V3 Create Leader Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 9. แก้ไขข้อมูลบุคลากรในผัง (หากเปลี่ยนชุดสิทธิ์ จะกลับเป็น PENDING_APPROVAL เพื่อรอผู้ใหญ่บ้านอนุมัติใหม่)
app.put('/api/v3/committee-leaders/:recordId', async (req, res) => {
    const { recordId } = req.params;
    const {
        village_id, custom_position_title, role_template_code,
        start_date, end_date, responsibilities
    } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const curRes = await client.query(`SELECT * FROM user_positions WHERE id = $1 LIMIT 1`, [recordId]);
        if (curRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลตำแหน่งนี้' });
        }
        const cur = curRes.rows[0];
        if (village_id && cur.village_id && String(cur.village_id) !== String(village_id)) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'ไม่อนุญาตให้แก้ไขข้อมูลข้ามหมู่บ้าน' });
        }

        const nextTpl = role_template_code || cur.role_template_code || 'COMMITTEE_GENERAL';
        const roleChanged = nextTpl !== cur.role_template_code;
        const nextStatus = roleChanged ? 'PENDING_APPROVAL' : cur.status;
        const canonicalPosId = CANONICAL_POSITION_ID[nextTpl] || cur.position_id || 14;

        await client.query(`
            UPDATE user_positions
            SET custom_position_title = $1,
                role_template_code = $2,
                position_id = $3,
                start_date = $4,
                end_date = $5,
                responsibilities = $6,
                status = $7
            WHERE id = $8
        `, [
            custom_position_title?.trim() || cur.custom_position_title,
            nextTpl,
            canonicalPosId,
            start_date || cur.start_date,
            end_date || null,
            responsibilities ?? cur.responsibilities,
            nextStatus,
            recordId
        ]);

        if (roleChanged && cur.account_id) {
            await syncUserAccountRoleFromPositions(client, cur.account_id);
        }

        await client.query('COMMIT');
        res.json({
            success: true,
            message: roleChanged
                ? 'แก้ไขชุดสิทธิ์แล้ว กรุณาให้ผู้ใหญ่บ้านกดอนุมัติด้วย PIN อีกครั้ง'
                : 'อัปเดตข้อมูลเรียบร้อยแล้ว'
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('V3 Update Leader Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 10. เช็กสถานะรหัส PIN อนุมัติของผู้ใหญ่บ้านประจำหมู่บ้าน
app.get('/api/v3/headman-pin/:villageId', async (req, res) => {
    const { villageId } = req.params;
    if (!isValidUuidV3(villageId)) {
        return res.status(400).json({ success: false, message: 'รหัสหมู่บ้านไม่ถูกต้อง' });
    }
    try {
        const vRes = await pgPool.query(`
            SELECT v.village_id, v.village_name, v.headman_account_id,
                   COALESCE(up.first_name || ' ' || up.last_name, '') AS headman_name
            FROM villages v
            LEFT JOIN user_accounts ua ON v.headman_account_id = ua.account_id
            LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
            WHERE v.village_id = $1::uuid
            LIMIT 1
        `, [villageId]);

        const pinRes = await pgPool.query(`
            SELECT pin_id, updated_at
            FROM sys_approval_pins
            WHERE village_id = $1::uuid AND pin_purpose = 'HEADMAN_APPROVAL' AND is_active = true
            LIMIT 1
        `, [villageId]);

        res.json({
            success: true,
            data: {
                village_id: villageId,
                village_name: vRes.rows[0]?.village_name || '',
                headman_account_id: vRes.rows[0]?.headman_account_id || null,
                headman_name: vRes.rows[0]?.headman_name?.trim() || 'ผู้ใหญ่บ้าน',
                has_pin: pinRes.rows.length > 0
            }
        });
    } catch (err) {
        console.error('V3 Check Headman PIN Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});
// 11. ตั้ง / เปลี่ยนรหัส PIN อนุมัติของผู้ใหญ่บ้าน (6 หลัก เก็บแบบ Hash ใน sys_approval_pins)
app.post('/api/v3/headman-pin/:villageId/setup', async (req, res) => {
    const { villageId } = req.params;
    const { account_id, old_pin, new_pin } = req.body;

    if (!isValidUuidV3(villageId) || !isValidUuidV3(account_id)) {
        return res.status(400).json({ success: false, message: 'ข้อมูลหมู่บ้านหรือผู้ใช้งานไม่ถูกต้อง' });
    }
    if (!new_pin || String(new_pin).trim().length < 4) {
        return res.status(400).json({ success: false, message: 'กรุณากำหนดรหัส PIN อย่างน้อย 4-6 หลัก' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // ตรวจสิทธิ์ผู้ตั้งรหัส (ต้องเป็นผู้ใหญ่บ้านของหมู่บ้านนี้ หรือ Super Admin / Admin Villages)
        const vRes = await client.query(`SELECT headman_account_id FROM villages WHERE village_id = $1::uuid LIMIT 1`, [villageId]);
        const accRes = await client.query(`SELECT role, village_id FROM user_accounts WHERE account_id = $1::uuid LIMIT 1`, [account_id]);
        const userRole = String(accRes.rows[0]?.role || '').toUpperCase();
        const isAllowed =
            String(vRes.rows[0]?.headman_account_id || '') === String(account_id) ||
            userRole === 'SUPER_ADMIN' ||
            userRole === 'HEADMAN' ||
            (String(accRes.rows[0]?.village_id || '') === String(villageId) && userRole.includes('ADMIN'));

        if (!isAllowed) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'เฉพาะผู้ใหญ่บ้านประจำหมู่บ้านเท่านั้นที่ตั้งรหัสอนุมัติได้' });
        }

        const existingRes = await client.query(`
            SELECT pin_id FROM sys_approval_pins
            WHERE village_id = $1::uuid AND pin_purpose = 'HEADMAN_APPROVAL' AND is_active = true
            LIMIT 1
        `, [villageId]);

        const cleanNewPin = String(new_pin).trim();

        if (existingRes.rows.length > 0) {
            const okOld = await verifyVillageHeadmanPin(client, villageId, old_pin);
            if (!okOld) {
                await client.query('ROLLBACK');
                return res.status(403).json({ success: false, message: 'รหัส PIN เดิมไม่ถูกต้อง' });
            }
            await client.query(`
                UPDATE sys_approval_pins
                SET pin_hash = $1, pin_code = 'HASHED', account_id = $2::uuid, updated_at = CURRENT_TIMESTAMP
                WHERE pin_id = $3
            `, [hashHeadmanPin(villageId, cleanNewPin), account_id, existingRes.rows[0].pin_id]);
        } else {
            await client.query(`
                INSERT INTO sys_approval_pins (account_id, village_id, scope_level, pin_purpose, pin_code, pin_hash, is_active)
                VALUES ($1::uuid, $2::uuid, 'VILLAGE', 'HEADMAN_APPROVAL', 'HASHED', $3, true)
            `, [account_id, villageId, hashHeadmanPin(villageId, cleanNewPin)]);
        }

        // หาก villages.headman_account_id ยังว่าง ให้ผูกเป็นผู้ใหญ่บ้านคนนี้ด้วย
        if (!vRes.rows[0]?.headman_account_id) {
            await client.query(`UPDATE villages SET headman_account_id = $1::uuid WHERE village_id = $2::uuid`, [account_id, villageId]);
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'บันทึกรหัส PIN อนุมัติของผู้ใหญ่บ้านเรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('V3 Setup Headman PIN Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 12. ผู้ใหญ่บ้านอนุมัติตำแหน่งด้วย PIN (รองรับทั้งอนุมัติรายคน และ อนุมัติทั้งผัง) -> ปรับสถานะประชาชนเป็นกรรมการทันที!
app.post('/api/v3/committee-leaders/approve', async (req, res) => {
    const { village_id, approver_account_id, pin_code, record_ids, committee_id, note } = req.body;

    if (!isValidUuidV3(village_id) || !isValidUuidV3(approver_account_id)) {
        return res.status(400).json({ success: false, message: 'ข้อมูลหมู่บ้านหรือผู้อนุมัติไม่ถูกต้อง' });
    }
    if (!pin_code) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส PIN อนุมัติของผู้ใหญ่บ้าน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. ตรวจ PIN ผู้ใหญ่บ้าน
        const pinOk = await verifyVillageHeadmanPin(client, village_id, pin_code);
        if (!pinOk) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'รหัส PIN อนุมัติของผู้ใหญ่บ้านไม่ถูกต้อง' });
        }

        // 2. ค้นหารายการที่รออนุมัติในหมู่บ้านนี้เท่านั้น
        let targetsRes;
        if (Array.isArray(record_ids) && record_ids.length > 0) {
            targetsRes = await client.query(`
                SELECT * FROM user_positions
                WHERE id = ANY($1::int[])
                  AND (village_id = $2::uuid OR village_id IS NULL)
                  AND is_active = true
            `, [record_ids.map(Number), village_id]);
        } else if (committee_id) {
            targetsRes = await client.query(`
                SELECT * FROM user_positions
                WHERE committee_id = $1
                  AND (village_id = $2::uuid OR village_id IS NULL)
                  AND status = 'PENDING_APPROVAL'
                  AND is_active = true
            `, [Number(committee_id), village_id]);
        } else {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'กรุณาระบุบุคคลหรือผังที่ต้องการอนุมัติ' });
        }

        if (targetsRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'ไม่พบรายการที่รออนุมัติ' });
        }

        let approvedCount = 0;
        for (const rec of targetsRes.rows) {
            // ผูกกับบัญชี Login จริงอัตโนมัติ (กรณีเพิ่งสมัครแอป)
            const realAccountId = await resolveRealUserAccountId(client, {
                accountId: rec.account_id,
                citizenId: rec.citizen_id
            });

            await client.query(`
                UPDATE user_positions
                SET status = 'ACTIVE',
                    is_active = true,
                    village_id = $1::uuid,
                    account_id = COALESCE($2::uuid, account_id),
                    approved_by = $3::uuid,
                    approved_at = CURRENT_TIMESTAMP,
                    approval_note = $4
                WHERE id = $5
            `, [village_id, realAccountId, approver_account_id, note || 'อนุมัติแต่งตั้งตำแหน่งโดยผู้ใหญ่บ้าน', rec.id]);

            // ปรับบทบาทใน user_accounts จาก CITIZEN -> COMMITTEE / VILLAGE_ADMIN / PLACE_MANAGER
            const roleShift = realAccountId
                ? await syncUserAccountRoleFromPositions(client, realAccountId)
                : { oldRole: 'NO_ACCOUNT', newRole: 'PENDING_REGISTER' };

            // บันทึกประวัติการอนุมัติลง sys_approval_logs
            await client.query(`
                INSERT INTO sys_approval_logs (
                    village_id, target_type, target_id, target_account_id,
                    action_type, old_status, new_status, old_role, new_role, approved_by, note
                ) VALUES ($1::uuid, 'USER_POSITION', $2, $3::uuid, 'APPROVE', $4, 'ACTIVE', $5, $6, $7::uuid, $8)
            `, [
                village_id,
                String(rec.id),
                realAccountId,
                rec.status,
                roleShift.oldRole,
                roleShift.newRole,
                approver_account_id,
                note || `อนุมัติตำแหน่ง ${rec.custom_position_title || rec.role_template_code}`
            ]);

            approvedCount += 1;
        }

        await client.query('COMMIT');
        res.json({
            success: true,
            message: `ผู้ใหญ่บ้านอนุมัติตำแหน่งสำเร็จ ${approvedCount} รายการ และปรับสิทธิ์การใช้งานเรียบร้อยแล้ว`
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('V3 Approve Leaders Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 13. ผู้ใหญ่บ้านถอดถอน / ยกเลิกตำแหน่งด้วย PIN -> ลดสิทธิ์กลับเป็น CITIZEN อัตโนมัติหากไม่มีตำแหน่งอื่น
app.post('/api/v3/committee-leaders/revoke', async (req, res) => {
    const { village_id, approver_account_id, pin_code, record_id, reason } = req.body;

    if (!isValidUuidV3(village_id) || !isValidUuidV3(approver_account_id) || !record_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const recRes = await client.query(
            `SELECT * FROM user_positions WHERE id = $1 AND (village_id = $2::uuid OR village_id IS NULL) LIMIT 1`,
            [Number(record_id), village_id]
        );
        if (recRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลตำแหน่งในหมู่บ้านนี้' });
        }
        const rec = recRes.rows[0];

        // หากรายการได้รับอนุมัติ (ACTIVE) แล้ว ต้องยืนยันรหัส PIN ผู้ใหญ่บ้านก่อนถอดถอน
        if (rec.status === 'ACTIVE') {
            const pinOk = await verifyVillageHeadmanPin(client, village_id, pin_code);
            if (!pinOk) {
                await client.query('ROLLBACK');
                return res.status(403).json({ success: false, message: 'รหัส PIN อนุมัติของผู้ใหญ่บ้านไม่ถูกต้อง' });
            }
        }

        await client.query(`
            UPDATE user_positions
            SET status = 'REVOKED',
                is_active = false,
                end_date = CURRENT_DATE,
                end_reason = $1
            WHERE id = $2
        `, [reason || 'พ้นจากตำแหน่ง/ถอดถอนโดยผู้ใหญ่บ้าน', rec.id]);

        const roleShift = rec.account_id
            ? await syncUserAccountRoleFromPositions(client, rec.account_id)
            : { oldRole: null, newRole: null };

        await client.query(`
            INSERT INTO sys_approval_logs (
                village_id, target_type, target_id, target_account_id,
                action_type, old_status, new_status, old_role, new_role, approved_by, note
            ) VALUES ($1::uuid, 'USER_POSITION', $2, $3::uuid, 'REVOKE', $4, 'REVOKED', $5, $6, $7::uuid, $8)
        `, [
            village_id,
            String(rec.id),
            rec.account_id,
            rec.status,
            roleShift.oldRole,
            roleShift.newRole,
            approver_account_id,
            reason || `ถอดถอนจากตำแหน่ง ${rec.custom_position_title || rec.role_template_code}`
        ]);

        await client.query('COMMIT');
        res.json({
            success: true,
            message: roleShift.newRole === 'CITIZEN'
                ? 'ถอดถอนออกจากตำแหน่งแล้ว และปรับสถานะกลับเป็นประชาชนทั่วไป (CITIZEN) เรียบร้อย'
                : 'ถอดถอนออกจากตำแหน่งเรียบร้อยแล้ว'
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('V3 Revoke Leader Error:', err);
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// 1. API ตรวจสอบความพร้อมของหมู่บ้าน 5 ข้อ (ครบ 100% จึงปลดล็อก Copy Link)
// =========================================================================
app.get('/api/villages/:villageId/registration-readiness', async (req, res) => {
    const { villageId } = req.params;
    const client = await pgPool.connect();

    try {
        const vRes = await client.query(`
            SELECT
                v.*,
                to_jsonb(v) AS v_json,
                ua.account_id AS headman_acc_id,
                ua.username_phone AS headman_phone,
                ua.profile_id AS headman_profile_id,
                to_jsonb(ua) AS ua_json,
                to_jsonb(up) AS up_json
            FROM villages v
            LEFT JOIN user_accounts ua
                ON ua.account_id::text = v.headman_account_id::text
                OR (ua.village_id::text = v.village_id::text AND UPPER(COALESCE(ua.role::text, '')) = 'HEADMAN')
            LEFT JOIN user_profiles up
                ON up.profile_id::text = ua.profile_id::text
            WHERE v.village_id::text = $1::text
            ORDER BY (ua.account_id::text = v.headman_account_id::text) DESC NULLS LAST
            LIMIT 1
        `, [String(villageId)]);

        if (vRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลหมู่บ้าน' });
        }

        const row = vRes.rows[0];
        const vJson = row.v_json || {};
        const uaJson = row.ua_json || {};
        const upJson = row.up_json || {};
        const targetProfileId = upJson.profile_id || row.headman_profile_id || null;

        // ข้อ 1: รูปโปรไฟล์ผู้ใหญ่บ้าน
        let avatarUrl =
            upJson.image_url ||
            upJson.user_image ||
            upJson.avatar_url ||
            upJson.profile_image ||
            upJson.photo_url ||
            uaJson.image_url ||
            uaJson.user_image ||
            uaJson.avatar_url ||
            '';

        if (!String(avatarUrl).trim() && targetProfileId) {
            try {
                const mediaRes = await client.query(`
                    SELECT image_url
                    FROM citizen_profiles_media
                    WHERE profile_id::text = $1::text
                    ORDER BY COALESCE(is_active, false) DESC, uploaded_at DESC NULLS LAST
                    LIMIT 1
                `, [String(targetProfileId)]);
                if (mediaRes.rows[0]?.image_url) {
                    avatarUrl = mediaRes.rows[0].image_url;
                }
            } catch (_) {}
        }

        const cleanAvatar = String(avatarUrl || '').trim();
        const step1Done = Boolean(cleanAvatar && !cleanAvatar.endsWith('/profile-img.jpg'));

        // ข้อ 2: จำนวนครัวเรือน และจำนวนประชากรในหมู่บ้าน
        const targetHouseholds = Number(
            vJson.total_households ?? vJson.household_count ?? vJson.households_target ?? 0
        ) || 0;
        const targetPopulation = Number(
            vJson.total_population ?? vJson.population_count ?? vJson.population_target ?? 0
        ) || 0;
        const step2Done = targetHouseholds > 0 && targetPopulation > 0;

        // ข้อ 3: บ้านเลขที่ในหมู่บ้าน
        let actualHouseholds = 0;
        try {
            const hCountRes = await client.query(`
                SELECT COUNT(*)::int AS cnt
                FROM households
                WHERE village_id::text = $1::text
            `, [String(villageId)]);
            actualHouseholds = Number(hCountRes.rows[0]?.cnt || 0);
        } catch (_) {
            actualHouseholds = 0;
        }
        const step3Done = targetHouseholds > 0 && actualHouseholds >= targetHouseholds;

        // ข้อ 4: ประชากรในบ้านเลขที่ / หมู่บ้าน
        let actualPopulation = 0;
        try {
            const mCountRes = await client.query(`
                SELECT COUNT(*)::int AS cnt
                FROM household_members hm
                JOIN households h ON hm.household_id::text = h.household_id::text
                WHERE h.village_id::text = $1::text
                  AND COALESCE(UPPER(hm.status::text), 'ACTIVE') <> 'MOVED_OUT'
            `, [String(villageId)]);
            actualPopulation = Number(mCountRes.rows[0]?.cnt || 0);
        } catch (_) {
            try {
                const pCountRes = await client.query(`
                    SELECT COUNT(*)::int AS cnt
                    FROM user_accounts
                    WHERE village_id::text = $1::text
                `, [String(villageId)]);
                actualPopulation = Number(pCountRes.rows[0]?.cnt || 0);
            } catch (_) {
                actualPopulation = 0;
            }
        }
        const step4Done = targetPopulation > 0 && actualPopulation >= targetPopulation;


// เช็กข้อ 5: ผู้ช่วยผู้ใหญ่บ้าน / ผู้ช่วยในผังผู้นำชุมชนครบ 2 คน
       // เช็กข้อ 5: ผู้ช่วยผู้ใหญ่บ้าน / ผู้ช่วยในผังผู้นำชุมชนครบ 2 คน (อิงตารางหลัก user_positions)
        let assistantCount = 0;
        try {
            const posRes = await client.query(`
                SELECT COUNT(*)::int AS cnt
                FROM user_positions upos
                LEFT JOIN sys_positions sp
                    ON sp.position_id::text = upos.position_id::text
                WHERE COALESCE(upos.village_id::text, upos.scope_id::text) = $1::text
                  AND COALESCE(upos.is_active, true) = true
                  AND COALESCE(UPPER(upos.status::text), 'ACTIVE') IN ('ACTIVE', 'APPROVED')
                  AND (
                      COALESCE(to_jsonb(upos)->>'custom_position_title', '') ILIKE '%ผู้ช่วย%'
                      OR COALESCE(to_jsonb(upos)->>'position_name', '') ILIKE '%ผู้ช่วย%'
                      OR COALESCE(to_jsonb(upos)->>'responsibilities', '') ILIKE '%ผู้ช่วย%'
                      OR COALESCE(to_jsonb(sp)->>'position_name', '') ILIKE '%ผู้ช่วย%'
                      OR COALESCE(to_jsonb(sp)->>'position_title', '') ILIKE '%ผู้ช่วย%'
                      OR UPPER(COALESCE(to_jsonb(upos)->>'role_template_code', '')) LIKE '%ASSISTANT%'
                      OR UPPER(COALESCE(to_jsonb(upos)->>'role_template_code', '')) LIKE '%DEPUTY%'
                  )
            `, [String(villageId)]);
            assistantCount = Number(posRes.rows[0]?.cnt || 0);
        } catch (_) {
            assistantCount = 0;
        }

        if (assistantCount === 0) {
            const fallbackAssistantQueries = [
                `
                    SELECT COUNT(*)::int AS cnt
                    FROM village_committees vc
                    WHERE vc.village_id::text = $1::text
                      AND COALESCE(UPPER(to_jsonb(vc)->>'status'), 'ACTIVE') IN ('ACTIVE', 'APPROVED')
                      AND (
                          COALESCE(to_jsonb(vc)->>'position_name', '') ILIKE '%ผู้ช่วย%'
                          OR COALESCE(to_jsonb(vc)->>'custom_position_title', '') ILIKE '%ผู้ช่วย%'
                          OR COALESCE(to_jsonb(vc)->>'committee_name', '') ILIKE '%ผู้ช่วย%'
                      )
                `,
                `
                    SELECT COUNT(*)::int AS cnt
                    FROM community_committees cc
                    WHERE cc.village_id::text = $1::text
                      AND COALESCE(UPPER(to_jsonb(cc)->>'status'), 'ACTIVE') IN ('ACTIVE', 'APPROVED')
                      AND (
                          COALESCE(to_jsonb(cc)->>'position_name', '') ILIKE '%ผู้ช่วย%'
                          OR COALESCE(to_jsonb(cc)->>'custom_position_title', '') ILIKE '%ผู้ช่วย%'
                          OR COALESCE(to_jsonb(cc)->>'committee_name', '') ILIKE '%ผู้ช่วย%'
                      )
                `
            ];

            for (const q of fallbackAssistantQueries) {
                try {
                    const r = await client.query(q, [String(villageId)]);
                    const c = Number(r.rows[0]?.cnt || 0);
                    if (c > assistantCount) assistantCount = c;
                } catch (_) {}
            }
        }
        const step5Done = assistantCount >= 2;

        const checklist = [
            {
                step: 1,
                key: 'profile_avatar',
                label: 'เพิ่มรูปโปรไฟล์ผู้ใหญ่บ้าน',
                completed: step1Done,
                detail: step1Done ? 'มีรูปโปรไฟล์แล้ว' : 'ยังไม่ได้อัปโหลดรูปโปรไฟล์'
            },
            {
                step: 2,
                key: 'village_stats',
                label: 'กรอกจำนวนครัวเรือนและจำนวนประชากรในหมู่บ้าน',
                completed: step2Done,
                detail: `ครัวเรือนเป้าหมาย ${targetHouseholds} | ประชากรเป้าหมาย ${targetPopulation}`
            },
            {
                step: 3,
                key: 'households_complete',
                label: 'เพิ่มบ้านเลขที่ในหมู่บ้านให้ครบ',
                completed: step3Done,
                detail: `เพิ่มแล้ว ${actualHouseholds} / ${targetHouseholds} หลัง`
            },
            {
                step: 4,
                key: 'population_complete',
                label: 'เพิ่มประชากรในบ้านเลขที่ให้ครบ',
                completed: step4Done,
                detail: `เพิ่มแล้ว ${actualPopulation} / ${targetPopulation} คน`
            },
            {
                step: 5,
                key: 'assistant_headmen',
                label: 'เพิ่มผังผู้นำชุมชน (ผู้ช่วยผู้ใหญ่บ้านครบ 2 คน)',
                completed: step5Done,
                detail: `ผู้ช่วยผู้ใหญ่บ้าน ${Math.min(assistantCount, 2)} / 2 คน`
            }
        ];

        const completedSteps = checklist.filter(c => c.completed).length;
        const completionPercent = Math.round((completedSteps / checklist.length) * 100);
        const isReadyToShare = completedSteps === checklist.length;

        const refCode = row.headman_acc_id || row.headman_phone || '';
        const shareLink = isReadyToShare
            ? `https://banrao.life/register-village${refCode ? `?ref=${encodeURIComponent(refCode)}` : ''}`
            : null;

        res.json({
            success: true,
            village_id: row.village_id,
            is_ready_to_share: isReadyToShare,
            completed_steps: completedSteps,
            total_steps: checklist.length,
            completion_percent: completionPercent,
            share_link: shareLink,
            checklist
        });
    } catch (error) {
        console.error('Readiness Check Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// 2. API เรียงลำดับสายผังผู้นำชุมชน + สถานะบัญชีสำหรับ Login
//    - ลำดับที่ 1: ผู้ใหญ่บ้าน
//    - ลำดับที่ 2: ผู้ช่วยผู้ใหญ่บ้านทั้ง 2 คน
//    - ลำดับที่ 3+: ตำแหน่ง/คณะทำงานอื่นๆ ของหมู่บ้าน
// =========================================================================
app.get('/api/villages/:villageId/leaders-line', async (req, res) => {
    const { villageId } = req.params;
    const client = await pgPool.connect();

    try {
        const result = await client.query(`
            SELECT
                vc.*,
                to_jsonb(vc) AS vc_json,
                ua.account_id AS linked_account_id,
                ua.username_phone,
                ua.is_active AS account_active,
                up.first_name,
                up.last_name,
                up.nickname,
                CASE
                    WHEN COALESCE(vc.position_name, '') ILIKE '%ผู้ใหญ่บ้าน%'
                     AND COALESCE(vc.position_name, '') NOT ILIKE '%ผู้ช่วย%' THEN 1
                    WHEN COALESCE(vc.position_name, '') ILIKE '%ผู้ช่วยผู้ใหญ่บ้าน%' THEN 2
                    ELSE 3
                END AS line_order
            FROM village_committees vc
            LEFT JOIN user_accounts ua ON ua.account_id = vc.account_id
            LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
            WHERE vc.village_id::text = $1::text
            ORDER BY line_order ASC, vc.assigned_at ASC NULLS LAST
        `, [String(villageId)]);

        const leaders = result.rows.map((r, idx) => {
            const hasAccount = Boolean(r.linked_account_id);
            const canLogin = Boolean(hasAccount && r.account_active !== false);
            return {
                line_no: idx + 1,
                line_group: r.line_order === 1 ? 'HEADMAN' : (r.line_order === 2 ? 'ASSISTANT_HEADMAN' : 'OTHER_COMMITTEE'),
                committee_id: r.committee_id,
                village_id: r.village_id,
                position_name: r.position_name,
                committee_name: r.committee_name,
                account_id: r.linked_account_id || null,
                username_phone: r.username_phone || null,
                full_name: [r.first_name, r.last_name].filter(Boolean).join(' ') || r.vc_json?.full_name || r.committee_name || null,
                nickname: r.nickname || null,
                has_account: hasAccount,
                can_login: canLogin,
                login_status_label: canLogin ? 'พร้อมเข้าสู่ระบบ (Login ได้แล้ว)' : 'ต้องลงทะเบียนบัญชีเพื่อ Login'
            };
        });

        res.json({
            success: true,
            village_id: villageId,
            total_leaders: leaders.length,
            assistant_headman_count: leaders.filter(l => l.line_group === 'ASSISTANT_HEADMAN').length,
            leaders
        });
    } catch (error) {
        console.error('Leaders Line Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// 3. API ลงทะเบียนบัญชีให้ผู้ช่วยผู้ใหญ่บ้าน / บุคคลในผัง เพื่อ Login เข้าระบบ
//    - สร้าง/ผูก user_profiles + user_accounts และอัปเดต account_id ในผังทันที
// =========================================================================
app.post('/api/villages/:villageId/leaders/register-account', async (req, res) => {
    const { villageId } = req.params;
    const {
        committee_id,
        phone_number,
        password,
        first_name,
        last_name,
        nickname,
        citizen_id,
        gender,
        dob,
        role
    } = req.body;

    if (!phone_number || !password || !first_name || !last_name) {
        return res.status(400).json({
            success: false,
            message: 'กรุณากรอกเบอร์โทรศัพท์ รหัสผ่าน ชื่อจริง และนามสกุลให้ครบถ้วน'
        });
    }

    const cleanPhone = String(phone_number).replace(/\D/g, '');
    if (cleanPhone.length !== 10) {
        return res.status(400).json({ success: false, message: 'เบอร์โทรศัพท์ต้องเป็นตัวเลข 10 หลัก' });
    }
    if (String(password).length < 6) {
        return res.status(400).json({ success: false, message: 'รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const existsPhone = await client.query(
            'SELECT account_id FROM user_accounts WHERE username_phone = $1 LIMIT 1',
            [cleanPhone]
        );
        if (existsPhone.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                message: 'เบอร์โทรศัพท์นี้มีบัญชีในระบบแล้ว สามารถใช้ Login ได้ทันที'
            });
        }

        const cleanCid = citizen_id ? String(citizen_id).replace(/\D/g, '').trim() : null;
        const finalCid = cleanCid || `999${Math.floor(Math.random() * 10000000000).toString().padStart(10, '0')}`;
        const finalGender = gender && String(gender).trim() !== '' ? String(gender).trim() : null;
        const finalDob = dob && String(dob).trim() !== '' ? String(dob).trim() : '1900-01-01';
        const finalRole = ['HEADMAN', 'CITIZEN'].includes(String(role || '').toUpperCase())
            ? String(role).toUpperCase()
            : 'CITIZEN';

        const profRes = await client.query(`
            INSERT INTO user_profiles (profile_id, first_name, last_name, nickname, citizen_id, gender, dob)
            VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
            RETURNING profile_id
        `, [first_name.trim(), last_name.trim(), nickname ? nickname.trim() : null, finalCid, finalGender, finalDob]);
        const newProfileId = profRes.rows[0].profile_id;

        const hashedPassword = await bcrypt.hash(String(password), 10);
        const accRes = await client.query(`
            INSERT INTO user_accounts (account_id, username_phone, password_hash, is_active, area_code, profile_id, role, village_id)
            VALUES (gen_random_uuid(), $1, $2, true, '100000', $3, $4, $5)
            RETURNING account_id
        `, [cleanPhone, hashedPassword, newProfileId, finalRole, villageId]);
        const newAccountId = accRes.rows[0].account_id;

        if (committee_id) {
            await client.query(`
                UPDATE village_committees
                SET account_id = $1
                WHERE committee_id::text = $2::text
                  AND village_id::text = $3::text
            `, [newAccountId, String(committee_id), String(villageId)]);
        }

        await client.query('COMMIT');
        res.json({
            success: true,
            message: 'ลงทะเบียนบัญชีสำเร็จ สามารถใช้เบอร์โทรศัพท์และรหัสผ่าน Login เข้าระบบได้ทันที',
            account_id: newAccountId,
            profile_id: newProfileId,
            username_phone: cleanPhone
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Leader Register Account Error:', error);
        res.status(500).json({ success: false, message: error.message });
    } finally {
        client.release();
    }
});




// =========================================================================
// [PARKGATE-SYSTEM-START] ระบบแพ็กเกจ (PARKGATE) + กระเป๋าเงินกลาง + SUPER ADMIN
// =========================================================================

// -------------------------------------------------------------------------
// [PKG-HELPER-01] คำนวณวันหมดอายุ นับถอยหลัง และสถานะแจ้งเตือนล่วงหน้า (Asia/Bangkok)
// -------------------------------------------------------------------------
function buildPackageStatusMeta(subRow, notifyDaysBefore = 30) {
    const now = new Date();
    const tz = 'Asia/Bangkok';
    const formatThaiDateTime = (d) => {
        if (!d) return null;
        return new Date(d).toLocaleString('th-TH', {
            timeZone: tz,
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    };

    if (!subRow) {
        return {
            has_subscription: false,
            package_code: null,
            package_name: 'ยังไม่ได้เลือกแพ็กเกจ',
            badge_tier: 'FREE',
            payment_status: 'UNSELECTED',
            expires_at: null,
            expires_at_th: null,
            days_remaining: null,
            is_expiring_soon: false,
            is_expired: false,
            should_prompt_package: true,
            prompt_reason: 'FIRST_TIME_UNSELECTED'
        };
    }

    const expiresAt = subRow.expires_at ? new Date(subRow.expires_at) : null;
    const diffMs = expiresAt ? expiresAt.getTime() - now.getTime() : null;
    const daysRemaining = diffMs !== null ? Math.ceil(diffMs / (1000 * 60 * 60 * 24)) : null;
    const isExpired = daysRemaining !== null ? daysRemaining <= 0 : false;
    const isExpiringSoon = daysRemaining !== null
        ? (!isExpired && daysRemaining <= Number(notifyDaysBefore || 30))
        : false;

    const neverSelectedOrUnpaid =
        !subRow.has_seen_package_prompt &&
        !['PAID', 'FREE_GRANTED'].includes(String(subRow.payment_status || '').toUpperCase());

    const shouldPromptPackage = neverSelectedOrUnpaid || isExpiringSoon || isExpired;
    let promptReason = null;
    if (neverSelectedOrUnpaid) promptReason = 'FIRST_TIME_UNSELECTED';
    else if (isExpired) promptReason = 'EXPIRED';
    else if (isExpiringSoon) promptReason = 'EXPIRING_SOON';

    return {
        has_subscription: true,
        subscription_id: subRow.subscription_id,
        package_id: subRow.package_id,
        package_code: subRow.package_code,
        package_name: subRow.package_name_th,
        badge_tier: subRow.badge_tier || 'FREE',
        payment_status: subRow.payment_status || 'PAID',
        payment_method: subRow.payment_method || null,
        amount_paid: Number(subRow.amount_paid || 0),
        started_at: subRow.started_at,
        expires_at: subRow.expires_at,
        expires_at_th: formatThaiDateTime(subRow.expires_at),
        days_remaining: daysRemaining,
        notify_days_before: Number(notifyDaysBefore || 30),
        is_expiring_soon: isExpiringSoon,
        is_expired: isExpired,
        should_prompt_package: shouldPromptPackage,
        prompt_reason: promptReason
    };
}
// -------------------------------------------------------------------------
// [PKG-HELPER-02] ตัวช่วยคำนวณรอบแจ้งเตือนเชิญชวนอัปเกรดสำหรับ User Free
// -------------------------------------------------------------------------
function buildFreeUpsellMeta(subRow, settingsRow) {
    const intervalDays = Math.max(1, Number(settingsRow?.free_upsell_interval_days || 7));
    const intervalWeeks = Number((intervalDays / 7).toFixed(1));
    const tier = String(subRow?.badge_tier || 'FREE').toUpperCase();
    const isFreeOrUnselected = !subRow || tier === 'FREE' || Number(subRow?.amount_paid || 0) === 0;

    if (!isFreeOrUnselected) {
        return {
            should_show_upsell: false,
            interval_days: intervalDays,
            interval_weeks: intervalWeeks,
            headline: settingsRow?.free_upsell_headline || '',
            message: settingsRow?.free_upsell_message || ''
        };
    }

    const now = Date.now();
    const lastShown = subRow?.last_upsell_shown_at ? new Date(subRow.last_upsell_shown_at).getTime() : 0;
    const elapsedDays = lastShown ? (now - lastShown) / (1000 * 60 * 60 * 24) : intervalDays;

    return {
        should_show_upsell: elapsedDays >= intervalDays,
        interval_days: intervalDays,
        interval_weeks: intervalWeeks,
        headline: settingsRow?.free_upsell_headline || 'อัปเกรดแพ็กเกจเพื่อปลดล็อกสิทธิ์และเพิ่มการมองเห็น!',
        message: settingsRow?.free_upsell_message || 'ปลดล็อกโพสต์สินค้าได้มากขึ้น ดันการมองเห็นสินค้า/บริการ และแชทประสิทธิภาพสูงขึ้น'
    };
}

// -------------------------------------------------------------------------
// [PKG-USER-01] GET /api/packages/overview — ดึงแพ็กเกจ + บริการ + สิทธิ์ + การตลาด Free
// -------------------------------------------------------------------------
app.get('/api/packages/overview', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    const villageId = String(req.query.village_id || '').trim();
    const audienceFilter = String(req.query.audience || '').trim().toUpperCase(); // กรองตามกลุ่มเป้าหมาย เช่น VILLAGE / USER / SHOP / BUSINESS
    const client = await pgPool.connect();

    try {
        // [1.1] ดึงการตั้งค่าระบบ (วันเตือนหมดอายุ + รอบวันเชิญชวน User Free)
        const settingsRes = await client.query(`
            SELECT * FROM package_system_settings WHERE setting_key = 'DEFAULT' LIMIT 1
        `);
        const settings = settingsRes.rows[0] || {
            notify_days_before: 30,
            free_village_years_default: 1,
            free_upsell_interval_days: 7,
            free_upsell_headline: 'อัปเกรดแพ็กเกจเพื่อปลดล็อกสิทธิ์และเพิ่มการมองเห็น!',
            free_upsell_message: 'ปลดล็อกโพสต์สินค้าได้มากขึ้น ดันการมองเห็นสินค้า/บริการ และแชทประสิทธิภาพสูงขึ้น',
            qr_prompt_info: 'สแกน QR Code เพื่อชำระเงินค่าแพ็กเกจ',
            timezone_name: 'Asia/Bangkok'
        };

        // [1.2] ดึงรายการแพ็กเกจทั้งหมดพร้อมฟีเจอร์ และข้อมูลระดับสิทธิ์ (target_audience, visibility_boost_level, chat_tier)
        const pkgRes = await client.query(`
            SELECT
                p.*,
                COALESCE(p.target_audience, 'ALL') AS target_audience,
                COALESCE(p.visibility_boost_level, 1) AS visibility_boost_level,
                COALESCE(p.chat_tier, 'STANDARD') AS chat_tier,
                COALESCE(
                    json_agg(
                        json_build_object(
                            'feature_id', pf.feature_id,
                            'feature_key', pf.feature_key,
                            'title_th', pf.title_th,
                            'description_th', pf.description_th,
                            'is_included', pf.is_included,
                            'sort_order', pf.sort_order
                        ) ORDER BY pf.sort_order ASC, pf.created_at ASC
                    ) FILTER (WHERE pf.feature_id IS NOT NULL),
                    '[]'::json
                ) AS features
            FROM packages p
            LEFT JOIN package_features pf ON pf.package_id = p.package_id
            WHERE p.is_active = true
              AND ($1 = '' OR UPPER(COALESCE(p.target_audience, 'ALL')) IN ('ALL', $1))
            GROUP BY p.package_id
            ORDER BY p.sort_order ASC, p.created_at ASC
        `, [audienceFilter]);

        // [1.3] ตรวจสอบสิทธิ์ใช้ฟรี 1-5 ปีของหมู่บ้าน (ถ้ามี village_id)
        let villageFreeYears = 0;
        let villageFreeUntil = null;
        if (villageId) {
            const vRes = await client.query(`
                SELECT
                    COALESCE((to_jsonb(v)->>'free_years')::int, 0) AS free_years,
                    (to_jsonb(v)->>'package_free_until')::timestamptz AS package_free_until
                FROM villages v
                WHERE v.village_id::text = $1::text
                LIMIT 1
            `, [villageId]);
            if (vRes.rows[0]) {
                villageFreeYears = Number(vRes.rows[0].free_years || 0);
                villageFreeUntil = vRes.rows[0].package_free_until || null;
            }
        }

        // [1.4] ดึงแพ็กเกจปัจจุบันของผู้ใช้งาน (ถ้าล็อกอินแล้ว)
        let subRow = null;
        if (accountId) {
            const sRes = await client.query(`
                SELECT
                    ups.*,
                    p.code AS package_code,
                    p.name_th AS package_name_th,
                    p.badge_tier,
                    p.max_shop_products,
                    COALESCE(p.target_audience, 'ALL') AS target_audience,
                    COALESCE(p.visibility_boost_level, 1) AS visibility_boost_level,
                    COALESCE(p.chat_tier, 'STANDARD') AS chat_tier
                FROM user_package_subscriptions ups
                JOIN packages p ON p.package_id = ups.package_id
                WHERE ups.account_id::text = $1::text
                ORDER BY ups.created_at DESC
                LIMIT 1
            `, [accountId]);
            subRow = sRes.rows[0] || null;
        }

        // [1.5] คำนวณสถานะวันหมดอายุและการแจ้งเตือนล่วงหน้า (Asia/Bangkok)
        const statusMeta = buildPackageStatusMeta(subRow, settings.notify_days_before);

        // [1.6] คำนวณสิทธิ์การใช้งานจริง (โควตาสินค้า, ระดับดันการมองเห็น, ระดับแชท)
        const fallbackFreePkg = pkgRes.rows.find((p) => p.code === 'FREE') || pkgRes.rows[0] || null;
        const entitlements = {
            target_audience: subRow?.target_audience || fallbackFreePkg?.target_audience || 'ALL',
            max_shop_products: subRow ? subRow.max_shop_products : (fallbackFreePkg?.max_shop_products ?? 10),
            visibility_boost_level: Number(subRow?.visibility_boost_level || fallbackFreePkg?.visibility_boost_level || 1),
            chat_tier: subRow?.chat_tier || fallbackFreePkg?.chat_tier || 'STANDARD'
        };

        // [1.7] คำนวณสถานะการตลาดเชิญชวน User Free ให้อัปเกรดตามรอบวัน/สัปดาห์
        const freeUpsell = buildFreeUpsellMeta(subRow, settings);

        return res.json({
            success: true,
            settings,
            village_grant: {
                free_years: villageFreeYears,
                package_free_until: villageFreeUntil,
                has_free_grant: villageFreeYears > 0 || Boolean(villageFreeUntil)
            },
            subscription: statusMeta,
            entitlements,
            free_upsell: freeUpsell,
            packages: pkgRes.rows
        });
    } catch (err) {
        console.error('[PKG-USER-01] Packages Overview Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// -------------------------------------------------------------------------
// [PKG-API-02] POST /api/packages/subscribe — ตรงกับคอลัมน์จริงของ packages, user_package_subscriptions, package_payments
// -------------------------------------------------------------------------
app.post('/api/packages/subscribe', async (req, res) => {
    const {
        account_id,
        village_id = null,
        package_id,
        payment_method = 'WALLET', // 'WALLET' | 'QR_CODE' | 'FREE'
        wallet_id = null,
        bank_account_id = null,
        qr_reference = null,
        receiver_name = null,
        receiver_owner_type = null,
        receiver_bank_name = null,
        receiver_account_number = null
    } = req.body;

    if (!account_id || !package_id) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id และ package_id' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // [1.1] ดึงข้อมูลแพ็กเกจจากตาราง packages
        const pkgRes = await client.query(`
            SELECT * FROM packages WHERE package_id::text = $1::text
        `, [String(package_id)]);

        if (pkgRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบแพ็กเกจที่เลือก' });
        }
        const pkg = pkgRes.rows[0];
        const priceAmount = Number(pkg.price_amount || 0);
        const pkgName = pkg.name_th || pkg.name_en || 'แพ็กเกจระบบ';
        const badgeTier = pkg.badge_tier || 'FREE';

        // [1.2] ดึงบัญชีผู้รับเงินจากที่ส่งมา หรือบัญชีระบบ/ธุรกิจ/หมู่บ้าน/ร้านค้าที่ผูกไว้
        let recvName = receiver_name;
        let recvOwnerType = receiver_owner_type || 'SYSTEM';
        let recvBankName = receiver_bank_name;
        let recvAccountNo = receiver_account_number;

        if (!recvName) {
            const bRes = await client.query(`
                SELECT bank_name_th, account_number, account_holder_name, owner_type
                FROM user_bank_accounts
                WHERE ($1 != '' AND bank_account_id::text = $1::text)
                   OR UPPER(owner_type) IN ('BUSINESS', 'VILLAGE', 'SHOP')
                ORDER BY is_default DESC, created_at ASC
                LIMIT 1
            `, [String(bank_account_id || '')]);

            if (bRes.rows.length > 0) {
                recvName = bRes.rows[0].account_holder_name;
                recvOwnerType = bRes.rows[0].owner_type || 'SYSTEM';
                recvBankName = bRes.rows[0].bank_name_th;
                recvAccountNo = bRes.rows[0].account_number;
            } else {
                recvName = 'ระบบชุมชนบ้านเรา (BAN RAO)';
                recvOwnerType = 'SYSTEM';
                recvBankName = 'บัญชีระบบกลาง';
                recvAccountNo = '-';
            }
        }

        // [1.3] ตรวจสอบวิธีชำระเงินและหักกระเป๋า (ถ้าเลือก WALLET)
        let paymentStatus = 'PAID';
        const methodUpper = String(payment_method || 'WALLET').toUpperCase();
        const refCode = qr_reference || `PK-${Date.now().toString().slice(-6)}`;

        if (methodUpper === 'WALLET' && priceAmount > 0) {
            if (!wallet_id) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: 'กรุณาเลือกกระเป๋าเงินที่จะหักยอด' });
            }
            const wRes = await client.query(`
                SELECT * FROM wallets WHERE wallet_id::text = $1::text FOR UPDATE
            `, [String(wallet_id)]);

            if (wRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ success: false, message: 'ไม่พบกระเป๋าเงิน' });
            }
            const bal = Number(wRes.rows[0].balance || 0);
            if (bal < priceAmount) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: 'ยอดเงินในกระเป๋าไม่เพียงพอ' });
            }

            await client.query(`
                UPDATE wallets SET balance = balance - $1, updated_at = NOW()
                WHERE wallet_id::text = $2::text
            `, [priceAmount, String(wallet_id)]);
            paymentStatus = 'PAID';
        } else if (methodUpper === 'QR_CODE' && priceAmount > 0) {
            paymentStatus = 'PENDING';
        }

        // [1.4] อัปเดตหรือเพิ่มรายการใน user_package_subscriptions
        const durationDays = Number(pkg.duration_days || 365);
        const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);
        const amountPaidToStore = paymentStatus === 'PAID' ? priceAmount : 0;

        const existingSub = await client.query(`
            SELECT subscription_id FROM user_package_subscriptions
            WHERE account_id::text = $1::text
            ORDER BY created_at DESC
            LIMIT 1
        `, [String(account_id)]);

        let subRow;
        if (existingSub.rows.length > 0) {
            const updSub = await client.query(`
                UPDATE user_package_subscriptions
                SET village_id = COALESCE($2::uuid, village_id),
                    package_id = $3::uuid,
                    payment_status = $4,
                    payment_method = $5,
                    amount_paid = $6,
                    started_at = NOW(),
                    expires_at = $7,
                    updated_at = NOW()
                WHERE subscription_id = $1::uuid
                RETURNING *
            `, [
                existingSub.rows[0].subscription_id,
                village_id || null,
                pkg.package_id,
                paymentStatus,
                methodUpper,
                amountPaidToStore,
                expiresAt.toISOString()
            ]);
            subRow = updSub.rows[0];
        } else {
            const insSub = await client.query(`
                INSERT INTO user_package_subscriptions (
                    account_id, village_id, package_id, payment_status,
                    payment_method, amount_paid, started_at, expires_at, created_at, updated_at
                )
                VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, NOW(), $7, NOW(), NOW())
                RETURNING *
            `, [
                account_id,
                village_id || null,
                pkg.package_id,
                paymentStatus,
                methodUpper,
                amountPaidToStore,
                expiresAt.toISOString()
            ]);
            subRow = insSub.rows[0];
        }

        // [1.5] บันทึกประวัติการชำระเงินลง package_payments ให้ตรงทุกคอลัมน์
        const receiptNo = `RCP-${Date.now()}`;
        const purposeTitle = `ชำระค่าแพ็กเกจ: ${pkgName} (${badgeTier})`;
        const lineItems = [
            {
                name: `${pkgName} (${pkg.billing_cycle === 'YEARLY' ? 'รายปี' : 'ตามรอบบิล'})`,
                qty: 1,
                price: priceAmount
            }
        ];
        const paymentRowStatus = paymentStatus === 'PAID' ? 'PAID' : 'PENDING';
        const slipNote = `RECEIPT:${receiptNo} | TO:${recvName} (${recvOwnerType}) | ${recvBankName} (${recvAccountNo})`;

        await client.query(`
            INSERT INTO package_payments (
                subscription_id, account_id, package_id, payment_method,
                amount, status, qr_reference, slip_or_ref_note, paid_at, created_at, updated_at
            )
            VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, NOW(), NOW())
        `, [
            subRow.subscription_id,
            account_id,
            pkg.package_id,
            methodUpper,
            priceAmount,
            paymentRowStatus,
            refCode,
            slipNote,
            paymentRowStatus === 'PAID' ? new Date().toISOString() : null
        ]);

        await client.query('COMMIT');
        return res.json({
            success: true,
            qr_reference: refCode,
            subscription: {
                ...subRow,
                package_name: pkgName,
                badge_tier: badgeTier
            },
            receipt: {
                receipt_no: receiptNo,
                qr_reference: refCode,
                tx_category: 'PACKAGE',
                receiver_name: recvName,
                receiver_owner_type: recvOwnerType,
                receiver_bank_name: recvBankName,
                receiver_account_number: recvAccountNo,
                purpose_title: purposeTitle,
                line_items: lineItems,
                total_amount: priceAmount,
                payment_status: paymentStatus
            }
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[PKG-API-02] Subscribe Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [WALLET-01] GET /api/wallets/my — ดึงกระเป๋าเงิน (User + หมู่บ้าน + ร้านค้า/ธุรกิจ)
// -------------------------------------------------------------------------
app.get('/api/wallets/my', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    if (!accountId) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    }

    const client = await pgPool.connect();
    try {
        await client.query(`
            INSERT INTO wallets (owner_type, owner_id, account_id, wallet_name, balance)
            SELECT
                'USER',
                ua.account_id,
                ua.account_id,
                COALESCE(
                    NULLIF(TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))), ''),
                    ua.username_phone,
                    'กระเป๋าผู้ใช้งาน'
                ),
                0.00
            FROM user_accounts ua
            LEFT JOIN user_profiles up ON up.profile_id::text = ua.profile_id::text
            WHERE ua.account_id::text = $1::text
            ON CONFLICT (owner_type, owner_id) DO NOTHING
        `, [accountId]);

        const wRes = await client.query(`
            SELECT
                w.wallet_id,
                w.owner_type,
                w.owner_id,
                w.account_id,
                CASE
                    WHEN w.owner_type = 'USER' THEN COALESCE(
                        NULLIF(TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))), ''),
                        w.wallet_name
                    )
                    WHEN w.owner_type = 'VILLAGE' THEN COALESCE(
                        NULLIF(TRIM(CONCAT('หมู่ที่ ', COALESCE(v.village_no::text, '-'), ' ', COALESCE(v.village_name, ''))), ''),
                        w.wallet_name
                    )
                    WHEN w.owner_type IN ('SHOP', 'BUSINESS') THEN COALESCE(
                        NULLIF(TRIM(cp.place_name), ''),
                        w.wallet_name
                    )
                    ELSE w.wallet_name
                END AS wallet_name,
                w.balance,
                w.currency,
                w.status
            FROM wallets w
            LEFT JOIN user_accounts ua ON w.owner_type = 'USER' AND ua.account_id = w.owner_id
            LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
            LEFT JOIN villages v ON w.owner_type = 'VILLAGE' AND v.village_id = w.owner_id
            LEFT JOIN community_places cp ON w.owner_type IN ('SHOP', 'BUSINESS') AND cp.place_id = w.owner_id
            WHERE w.account_id::text = $1::text
               OR (w.owner_type = 'USER' AND w.owner_id::text = $1::text)
               OR (w.owner_type = 'VILLAGE' AND v.headman_account_id::text = $1::text)
            ORDER BY
                CASE w.owner_type
                    WHEN 'USER' THEN 1
                    WHEN 'VILLAGE' THEN 2
                    WHEN 'SHOP' THEN 3
                    ELSE 4
                END ASC,
                w.created_at ASC
        `, [accountId]);

        return res.json({ success: true, wallets: wRes.rows });
    } catch (err) {
        console.error('[WALLET-01] Get My Wallets Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [WALLET-02] POST /api/wallets/topup — เติมเงินเข้ากระเป๋าเงิน (ทดสอบ/ยืนยัน QR)
// -------------------------------------------------------------------------
app.post('/api/wallets/topup', async (req, res) => {
    const { wallet_id, amount, note = 'เติมเงินเข้ากระเป๋า', created_by = null } = req.body;
    const numAmount = Number(amount || 0);
    if (!wallet_id || numAmount <= 0) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุกระเป๋าเงินและจำนวนเงินที่ถูกต้อง' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const wRes = await client.query(`
            SELECT * FROM wallets WHERE wallet_id::text = $1::text FOR UPDATE
        `, [String(wallet_id)]);

        if (wRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบกระเป๋าเงิน' });
        }

        const wallet = wRes.rows[0];
        const beforeBal = Number(wallet.balance || 0);
        const afterBal = beforeBal + numAmount;

        await client.query(`
            UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2
        `, [afterBal, wallet.wallet_id]);

        await client.query(`
            INSERT INTO wallet_transactions (
                wallet_id, tx_type, direction, amount, balance_before, balance_after,
                reference_type, description, created_by
            )
            VALUES ($1, 'DEPOSIT', 'IN', $2, $3, $4, 'TOPUP', $5, $6)
        `, [wallet.wallet_id, numAmount, beforeBal, afterBal, note, created_by || null]);

        await client.query('COMMIT');
        return res.json({ success: true, balance: afterBal });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});
app.put('/api/super-admin/packages/settings', async (req, res) => {
    const {
        notify_days_before,
        free_village_years_default,
        qr_prompt_info,
        free_upsell_interval_days,
        free_upsell_headline,
        free_upsell_message,
        updated_by
    } = req.body;

    const days = Math.max(1, Number(notify_days_before ?? 30));
    const freeYears = Math.min(5, Math.max(0, Number(free_village_years_default ?? 1)));
    const upsellDays = Math.max(1, Number(free_upsell_interval_days ?? 7));
    const upsellHeadline =
        free_upsell_headline !== undefined && String(free_upsell_headline).trim() !== ''
            ? String(free_upsell_headline).trim()
            : 'อัปเกรดแพ็กเกจเพื่อปลดล็อกสิทธิ์และเพิ่มการมองเห็น!';
    const upsellMessage =
        free_upsell_message !== undefined && String(free_upsell_message).trim() !== ''
            ? String(free_upsell_message).trim()
            : 'ปลดล็อกโพสต์สินค้าได้มากขึ้น ดันการมองเห็นสินค้า/บริการ และแชทประสิทธิภาพสูงขึ้น';

    const client = await pgPool.connect();
    try {
        const r = await client.query(`
            INSERT INTO package_system_settings (
                setting_key,
                notify_days_before,
                free_village_years_default,
                qr_prompt_info,
                free_upsell_interval_days,
                free_upsell_headline,
                free_upsell_message,
                timezone_name,
                updated_by,
                updated_at
            )
            VALUES ('DEFAULT', $1, $2, $3, $4, $5, $6, 'Asia/Bangkok', $7, NOW())
            ON CONFLICT (setting_key) DO UPDATE SET
                notify_days_before = EXCLUDED.notify_days_before,
                free_village_years_default = EXCLUDED.free_village_years_default,
                qr_prompt_info = COALESCE(EXCLUDED.qr_prompt_info, package_system_settings.qr_prompt_info),
                free_upsell_interval_days = EXCLUDED.free_upsell_interval_days,
                free_upsell_headline = EXCLUDED.free_upsell_headline,
                free_upsell_message = EXCLUDED.free_upsell_message,
                updated_by = EXCLUDED.updated_by,
                updated_at = NOW()
            RETURNING *
        `, [
            days,
            freeYears,
            qr_prompt_info ?? null,
            upsellDays,
            upsellHeadline,
            upsellMessage,
            updated_by || null
        ]);

        return res.json({ success: true, settings: r.rows[0] });
    } catch (err) {
        console.error('[SUPER-ADMIN-01] Update Package Settings Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});
// -------------------------------------------------------------------------
// [SUPER-ADMIN-02] POST / PUT / DELETE /api/super-admin/packages — จัดการแพ็กเกจ/บริการ/ราคา
// -------------------------------------------------------------------------
app.post('/api/super-admin/packages', async (req, res) => {
    const {
        code, name_th, name_en, badge_tier = 'SILVER',
        price_amount = 0, billing_cycle = 'YEARLY', duration_days = 365,
        max_shop_products = null, sort_order = 10, features = []
    } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const pRes = await client.query(`
            INSERT INTO packages (
                code, name_th, name_en, badge_tier, price_amount, billing_cycle, duration_days, max_shop_products, is_active, sort_order
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)
            RETURNING *
        `, [
            String(code).toUpperCase(),
            name_th,
            name_en || name_th,
            badge_tier,
            Number(price_amount || 0),
            billing_cycle,
            Number(duration_days || 365),
            max_shop_products,
            Number(sort_order || 10)
        ]);

        const pkg = pRes.rows[0];
        if (Array.isArray(features)) {
            for (let i = 0; i < features.length; i++) {
                const f = features[i];
                if (!f || !f.title_th) continue;
                await client.query(`
                    INSERT INTO package_features (package_id, feature_key, title_th, description_th, is_included, sort_order)
                    VALUES ($1::uuid, $2, $3, $4, $5, $6)
                `, [pkg.package_id, f.feature_key || `feat_${i + 1}`, f.title_th, f.description_th || '', f.is_included !== false, i + 1]);
            }
        }

        await client.query('COMMIT');
        return res.json({ success: true, package: pkg });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

app.put('/api/super-admin/packages/:packageId', async (req, res) => {
    const { packageId } = req.params;
    const {
        name_th, name_en, badge_tier, price_amount,
        billing_cycle, duration_days, max_shop_products, is_active, sort_order, features
    } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const uRes = await client.query(`
            UPDATE packages SET
                name_th = COALESCE($2, name_th),
                name_en = COALESCE($3, name_en),
                badge_tier = COALESCE($4, badge_tier),
                price_amount = COALESCE($5, price_amount),
                billing_cycle = COALESCE($6, billing_cycle),
                duration_days = COALESCE($7, duration_days),
                max_shop_products = $8,
                is_active = COALESCE($9, is_active),
                sort_order = COALESCE($10, sort_order),
                updated_at = NOW()
            WHERE package_id::text = $1::text
            RETURNING *
        `, [
            String(packageId),
            name_th ?? null,
            name_en ?? null,
            badge_tier ?? null,
            price_amount !== undefined ? Number(price_amount) : null,
            billing_cycle ?? null,
            duration_days !== undefined ? Number(duration_days) : null,
            max_shop_products !== undefined ? max_shop_products : null,
            is_active !== undefined ? Boolean(is_active) : null,
            sort_order !== undefined ? Number(sort_order) : null
        ]);

        if (uRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบแพ็กเกจ' });
        }

        if (Array.isArray(features)) {
            await client.query(`DELETE FROM package_features WHERE package_id::text = $1::text`, [String(packageId)]);
            for (let i = 0; i < features.length; i++) {
                const f = features[i];
                if (!f || !f.title_th) continue;
                await client.query(`
                    INSERT INTO package_features (package_id, feature_key, title_th, description_th, is_included, sort_order)
                    VALUES ($1::uuid, $2, $3, $4, $5, $6)
                `, [String(packageId), f.feature_key || `feat_${i + 1}`, f.title_th, f.description_th || '', f.is_included !== false, i + 1]);
            }
        }

        await client.query('COMMIT');
        return res.json({ success: true, package: uRes.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

app.delete('/api/super-admin/packages/:packageId', async (req, res) => {
    const { packageId } = req.params;
    const client = await pgPool.connect();
    try {
        await client.query(`DELETE FROM packages WHERE package_id::text = $1::text`, [String(packageId)]);
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [SUPER-ADMIN-03] GET / PUT /api/super-admin/package-users — รายชื่อผู้ใช้ & วันหมดอายุ
// -------------------------------------------------------------------------
app.get('/api/super-admin/package-users', async (req, res) => {
    const client = await pgPool.connect();
    try {
        const sRes = await client.query(`
            SELECT notify_days_before FROM package_system_settings WHERE setting_key = 'DEFAULT' LIMIT 1
        `);
        const notifyDays = Number(sRes.rows[0]?.notify_days_before || 30);

        const r = await client.query(`
            SELECT
                ua.account_id,
                ua.username_phone,
                ua.role,
                ua.village_id,
                up.first_name,
                up.last_name,
                v.village_no,
                v.village_name,
                latest_sub.subscription_id,
                latest_sub.package_id,
                latest_sub.payment_status,
                latest_sub.payment_method,
                latest_sub.amount_paid,
                latest_sub.expires_at,
                latest_sub.has_seen_package_prompt,
                p.code AS package_code,
                p.name_th AS package_name_th,
                p.badge_tier
            FROM user_accounts ua
            LEFT JOIN user_profiles up ON up.profile_id::text = ua.profile_id::text
            LEFT JOIN villages v ON v.village_id::text = ua.village_id::text
            LEFT JOIN LATERAL (
                SELECT *
                FROM user_package_subscriptions ups
                WHERE ups.account_id::text = ua.account_id::text
                ORDER BY ups.created_at DESC
                LIMIT 1
            ) latest_sub ON true
            LEFT JOIN packages p ON p.package_id = latest_sub.package_id
            ORDER BY latest_sub.expires_at ASC NULLS LAST, ua.created_at DESC NULLS LAST
            LIMIT 200
        `);

        const items = r.rows.map((row) => ({
            ...row,
            status_meta: buildPackageStatusMeta(
                row.subscription_id ? row : null,
                notifyDays
            )
        }));

        return res.json({ success: true, notify_days_before: notifyDays, users: items });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

app.put('/api/super-admin/package-users/:subscriptionId', async (req, res) => {
    const { subscriptionId } = req.params;
    const { expires_at, payment_status, package_id } = req.body;
    const client = await pgPool.connect();
    try {
        const r = await client.query(`
            UPDATE user_package_subscriptions SET
                expires_at = COALESCE($2::timestamptz, expires_at),
                payment_status = COALESCE($3, payment_status),
                package_id = COALESCE($4::uuid, package_id),
                updated_at = NOW()
            WHERE subscription_id::text = $1::text
            RETURNING *
        `, [String(subscriptionId), expires_at || null, payment_status || null, package_id || null]);

        if (r.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบรายการสมัครแพ็กเกจ' });
        }
        return res.json({ success: true, subscription: r.rows[0] });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// [PARKGATE-SYSTEM-END]
// =========================================================================



// =========================================================================
// [PAY-API-START] ผูกบัญชีธนาคาร + รหัสยืนยัน PIN + ใบเสร็จ/QR (หน้าบ้าน & หลังบ้าน)
// =========================================================================

const DEFAULT_INITIAL_PIN = '000000'; // รหัสเริ่มต้นสำหรับผูกบัญชีครั้งแรก

// [PAY-HELPER-01] ตรวจรหัสยืนยัน PIN ของบัญชี (ถ้ายังไม่เคยตั้ง ให้ใช้รหัสเริ่มต้น '000000' ได้)
async function verifyAccountPin(client, accountId, inputPin) {
    const cleanPin = String(inputPin || '').trim();
    if (!cleanPin) {
        return { ok: false, message: 'กรุณากรอกรหัสยืนยัน (PIN)' };
    }

    const pinRes = await client.query(`
        SELECT * FROM user_security_pins WHERE account_id::text = $1::text LIMIT 1
    `, [String(accountId)]);

    if (pinRes.rows.length === 0) {
        if (cleanPin === DEFAULT_INITIAL_PIN) {
            return { ok: true, usedDefaultPin: true };
        }
        return {
            ok: false,
            message: `รหัสยืนยันไม่ถูกต้อง (รหัสเริ่มต้นสำหรับการผูกบัญชีคือ ${DEFAULT_INITIAL_PIN})`
        };
    }

    const row = pinRes.rows[0];
    if (cleanPin === String(row.pin_hash)) {
        return { ok: true, usedDefaultPin: Boolean(row.is_default_pin) };
    }
    return { ok: false, message: 'รหัสยืนยัน (PIN) ไม่ถูกต้อง' };
}

// [PAY-API-01] GET /api/payment-methods/my — ดึงบัญชีธนาคารที่ผูก + ข้อมูลชื่อผู้ใช้งาน/หมู่บ้าน/ร้านค้า
app.get('/api/payment-methods/my', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    if (!accountId) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    }

    const client = await pgPool.connect();
    try {
        const accRes = await client.query(`
            SELECT
                ua.account_id,
                ua.username_phone,
                ua.village_id,
                TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS full_name,
                v.village_name,
                v.village_no
            FROM user_accounts ua
            LEFT JOIN user_profiles up ON up.profile_id::text = ua.profile_id::text
            LEFT JOIN villages v ON v.village_id::text = ua.village_id::text
            WHERE ua.account_id::text = $1::text
            LIMIT 1
        `, [accountId]);

        const pinRes = await client.query(`
            SELECT is_default_pin, updated_at FROM user_security_pins WHERE account_id::text = $1::text LIMIT 1
        `, [accountId]);

        const bankRes = await client.query(`
            SELECT *
            FROM user_bank_accounts
            WHERE account_id::text = $1::text AND status = 'ACTIVE'
            ORDER BY is_default DESC, created_at DESC
        `, [accountId]);

        return res.json({
            success: true,
            account_info: accRes.rows[0] || null,
            pin_status: {
                has_custom_pin: pinRes.rows.length > 0 && !pinRes.rows[0].is_default_pin,
                default_pin_hint: DEFAULT_INITIAL_PIN
            },
            bank_accounts: bankRes.rows
        });
    } catch (err) {
        console.error('[PAY-API-01] Get Payment Methods Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// [PAY-API-02] POST /api/payment-methods/pin — ตั้งหรือเปลี่ยนรหัสยืนยัน (PIN)
app.post('/api/payment-methods/pin', async (req, res) => {
    const { account_id, current_pin, new_pin } = req.body;
    const cleanNewPin = String(new_pin || '').trim();
    if (!account_id || cleanNewPin.length < 4) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id และรหัสยืนยันใหม่อย่างน้อย 4 หลัก' });
    }

    const client = await pgPool.connect();
    try {
        const check = await verifyAccountPin(client, account_id, current_pin);
        if (!check.ok) {
            return res.status(401).json({ success: false, message: check.message });
        }

        await client.query(`
            INSERT INTO user_security_pins (account_id, pin_hash, is_default_pin, updated_at)
            VALUES ($1::uuid, $2, false, NOW())
            ON CONFLICT (account_id) DO UPDATE SET
                pin_hash = EXCLUDED.pin_hash,
                is_default_pin = false,
                updated_at = NOW()
        `, [String(account_id), cleanNewPin]);

        return res.json({ success: true, message: 'บันทึกรหัสยืนยัน (PIN) ใหม่เรียบร้อยแล้ว' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// [PAY-API-03] POST /api/payment-methods/bank-accounts — เพิ่มบัญชีธนาคารรับเงิน (ต้องใช้ PIN + ตรวจกฎชื่อบัญชี)
app.post('/api/payment-methods/bank-accounts', async (req, res) => {
    const {
        account_id,
        created_by = null,
        owner_type = 'USER', // 'USER' | 'VILLAGE' | 'SHOP' | 'BUSINESS'
        owner_ref_id = null,
        bank_code,
        bank_name_th,
        account_number,
        account_holder_name,
        pin,
        is_default = false,
        bypass_pin_for_admin = false
    } = req.body;

    if (!account_id || !bank_code || !bank_name_th || !account_number || !account_holder_name) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกข้อมูลบัญชีธนาคารให้ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        if (!bypass_pin_for_admin) {
            const pinCheck = await verifyAccountPin(client, account_id, pin);
            if (!pinCheck.ok) {
                await client.query('ROLLBACK');
                return res.status(401).json({ success: false, message: pinCheck.message });
            }
        }

        const normOwnerType = String(owner_type || 'USER').toUpperCase();
        const holderNameClean = String(account_holder_name).trim();

        // ดึงชื่อผู้ใช้งานเจ้าของบัญชีเพื่อบังคับกฎชื่อบัญชี
        const uRes = await client.query(`
            SELECT
                TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS full_name,
                ua.username_phone
            FROM user_accounts ua
            LEFT JOIN user_profiles up ON up.profile_id::text = ua.profile_id::text
            WHERE ua.account_id::text = $1::text
            LIMIT 1
        `, [String(account_id)]);

        const userFullName = String(uRes.rows[0]?.full_name || '').trim();
        let holderTypeTag = 'ACCOUNT_OWNER';

        if (normOwnerType === 'USER') {
            holderTypeTag = 'USER_MATCH';
            if (userFullName && holderNameClean !== userFullName) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    success: false,
                    message: `สำหรับบัญชีผู้ใช้งาน (USER) ชื่อบัญชีธนาคารต้องตรงกับชื่อผู้ใช้งาน "${userFullName}" (ยกเว้นบัญชีหมู่บ้าน ร้านค้า หรือเจ้าของกิจการ)`
                });
            }
        }

        if (is_default) {
            await client.query(`
                UPDATE user_bank_accounts SET is_default = false WHERE account_id::text = $1::text
            `, [String(account_id)]);
        }

        const ins = await client.query(`
            INSERT INTO user_bank_accounts (
                account_id, owner_type, owner_ref_id, bank_code, bank_name_th,
                account_number, account_holder_name, account_holder_type, is_default, created_by
            )
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING *
        `, [
            String(account_id),
            normOwnerType,
            owner_ref_id || null,
            String(bank_code).toUpperCase(),
            String(bank_name_th).trim(),
            String(account_number).trim(),
            holderNameClean,
            holderTypeTag,
            Boolean(is_default),
            created_by || String(account_id)
        ]);

        await client.query('COMMIT');
        return res.json({ success: true, bank_account: ins.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[PAY-API-03] Add Bank Account Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// [PAY-API-04] POST /api/receipts/generate-qr — สร้างใบเสร็จ & QR Payload เก็บรายละเอียดผู้รับเงิน + รายการที่จ่าย
app.post('/api/receipts/generate-qr', async (req, res) => {
    const {
        tx_category = 'PACKAGE', // 'PACKAGE' | 'SHOP_ORDER' | 'WITHDRAWAL' | 'TRANSFER'
        payer_account_id = null,
        payer_name = 'ผู้ใช้งานระบบ',
        receiver_account_id = null,
        receiver_owner_type = 'SYSTEM', // 'USER' | 'VILLAGE' | 'SHOP' | 'BUSINESS' | 'SYSTEM'
        receiver_name = 'ระบบชุมชนบ้านเรา (BAN RAO)',
        receiver_bank_name = null,
        receiver_account_number = null,
        purpose_title = 'ชำระค่าบริการระบบ',
        line_items = [],
        total_amount = 0,
        payment_method = 'QR_CODE',
        payment_status = 'PENDING'
    } = req.body;

    const client = await pgPool.connect();
    try {
        const nowIso = new Date().toISOString();
        const issuedAtTh = new Date().toLocaleString('th-TH', {
            timeZone: 'Asia/Bangkok',
            dateStyle: 'medium',
            timeStyle: 'short'
        });
        const stamp = Date.now();
        const receiptNo = `RCP-${stamp}`;
        const qrRef = `QR-${stamp.toString().slice(-8)}`;
        const itemsArr = Array.isArray(line_items) && line_items.length > 0
            ? line_items
            : [{ name: purpose_title, qty: 1, price: Number(total_amount || 0) }];

        const qrPayload = {
            schema_version: 'BANRAO_QR_V1',
            scan_type: tx_category === 'SHOP_ORDER' ? 'SHOP_PAY_READY' : 'RECEIPT_AND_PAY',
            receipt_no: receiptNo,
            qr_reference: qrRef,
            issued_at_iso: nowIso,
            issued_at_th: issuedAtTh,
            payer: {
                account_id: payer_account_id,
                name: payer_name
            },
            receiver: {
                account_id: receiver_account_id,
                owner_type: receiver_owner_type,
                name: receiver_name,
                bank_name: receiver_bank_name,
                account_number: receiver_account_number
            },
            purpose_title,
            line_items: itemsArr,
            total_amount: Number(total_amount || 0),
            currency: 'THB'
        };

        const r = await client.query(`
            INSERT INTO payment_receipts (
                receipt_no, qr_reference, tx_category, payer_account_id, payer_name,
                receiver_account_id, receiver_owner_type, receiver_name,
                receiver_bank_name, receiver_account_number, purpose_title,
                line_items, total_amount, payment_method, payment_status, qr_payload_json, paid_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16::jsonb, $17)
            RETURNING *
        `, [
            receiptNo,
            qrRef,
            tx_category,
            payer_account_id || null,
            payer_name,
            receiver_account_id || null,
            receiver_owner_type,
            receiver_name,
            receiver_bank_name || null,
            receiver_account_number || null,
            purpose_title,
            JSON.stringify(itemsArr),
            Number(total_amount || 0),
            payment_method,
            payment_status,
            JSON.stringify(qrPayload),
            payment_status === 'PAID' ? nowIso : null
        ]);

        return res.json({ success: true, receipt: r.rows[0], qr_payload: qrPayload });
    } catch (err) {
        console.error('[PAY-API-04] Generate QR Receipt Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// -------------------------------------------------------------------------
// [BANK-API-01] GET /api/banks — ดึงรายชื่อธนาคาร + โลโก้ + สีประจำธนาคารจาก Database
// -------------------------------------------------------------------------
app.get('/api/banks', async (req, res) => {
    const client = await pgPool.connect();
    try {
        const r = await client.query(`
            SELECT
                bank_id,
                bank_code,
                bank_name_th,
                bank_name_en,
                COALESCE(NULLIF(TRIM(short_label), ''), CONCAT(bank_code, ' — ', bank_name_th)) AS short_label,
                COALESCE(logo_url, '') AS logo_url,
                COALESCE(NULLIF(TRIM(brand_color), ''), '#0f172a') AS brand_color,
                is_active,
                sort_order
            FROM bank_master
            WHERE is_active = true
            ORDER BY sort_order ASC, created_at ASC
        `);
        return res.json({ success: true, banks: r.rows });
    } catch (err) {
        console.error('[BANK-API-01] Get Banks Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [BANK-API-02] POST /api/super-admin/banks — เพิ่ม/อัปเดตธนาคาร + โลโก้ + สีประจำธนาคาร
// -------------------------------------------------------------------------
app.post('/api/super-admin/banks', async (req, res) => {
    const {
        bank_code,
        bank_name_th,
        bank_name_en = '',
        short_label = '',
        logo_url = '',
        brand_color = '#0f172a',
        sort_order = 10,
        is_active = true
    } = req.body;

    if (!bank_code || !bank_name_th) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ bank_code และ bank_name_th' });
    }

    const codeClean = String(bank_code).trim().toUpperCase();
    const nameThClean = String(bank_name_th).trim();
    const labelClean = String(short_label || '').trim() || `${codeClean} — ${nameThClean}`;
    const logoClean = String(logo_url || '').trim() || null;
    const colorClean = String(brand_color || '#0f172a').trim();

    const client = await pgPool.connect();
    try {
        const r = await client.query(`
            INSERT INTO bank_master (
                bank_code, bank_name_th, bank_name_en, short_label, logo_url, brand_color, is_active, sort_order, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
            ON CONFLICT (bank_code) DO UPDATE SET
                bank_name_th = EXCLUDED.bank_name_th,
                bank_name_en = COALESCE(NULLIF(EXCLUDED.bank_name_en, ''), bank_master.bank_name_en),
                short_label = EXCLUDED.short_label,
                logo_url = COALESCE(EXCLUDED.logo_url, bank_master.logo_url),
                brand_color = EXCLUDED.brand_color,
                is_active = EXCLUDED.is_active,
                sort_order = EXCLUDED.sort_order,
                updated_at = NOW()
            RETURNING *
        `, [
            codeClean,
            nameThClean,
            String(bank_name_en).trim(),
            labelClean,
            logoClean,
            colorClean,
            Boolean(is_active),
            Number(sort_order || 10)
        ]);

        return res.json({ success: true, bank: r.rows[0] });
    } catch (err) {
        console.error('[BANK-API-02] Save Bank Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// [PAY-API-END]
// =========================================================================

// -------------------------------------------------------------------------
// [RECON-API-01] GET /api/payment-methods/bank-summary — สรุปยอดเงินเข้าบัญชีรายวัน/รายเดือน (แบบไทย) + สำเร็จ/ไม่สำเร็จ
// -------------------------------------------------------------------------
app.get('/api/payment-methods/bank-summary', async (req, res) => {
    const bankAccountId = String(req.query.bank_account_id || '').trim();
    const accountId = String(req.query.account_id || '').trim();
    const client = await pgPool.connect();

    try {
        // [1.1] ดึงรายการตรวจสอบ/กระทบยอดที่เกี่ยวข้อง
        const listRes = await client.query(`
            SELECT *
            FROM bank_incoming_verifications
            WHERE ($1 = '' OR bank_account_id::text = $1::text)
              AND ($2 = '' OR target_account_id::text = $2::text)
            ORDER BY created_at DESC
        `, [bankAccountId, accountId]);

        const rows = listRes.rows || [];
        const tz = 'Asia/Bangkok';
        const todayKey = new Date().toLocaleDateString('th-TH', {
            timeZone: tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        });
        const monthKey = new Date().toLocaleDateString('th-TH', {
            timeZone: tz,
            year: 'numeric',
            month: 'long'
        });

        let dailySuccessAmount = 0;
        let dailySuccessCount = 0;
        let dailyFailedCount = 0;

        let monthlySuccessAmount = 0;
        let monthlySuccessCount = 0;
        let monthlyFailedCount = 0;

        for (const r of rows) {
            const dt = new Date(r.created_at);
            const rDay = dt.toLocaleDateString('th-TH', {
                timeZone: tz,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            });
            const rMonth = dt.toLocaleDateString('th-TH', {
                timeZone: tz,
                year: 'numeric',
                month: 'long'
            });

            const status = String(r.verification_status || '').toUpperCase();
            const isSuccess = status === 'APPROVED' || status === 'PAID';
            const isFailed = status === 'REJECTED' || status === 'FAILED';
            const amt = Number(r.matched_amount ?? r.claimed_amount ?? 0);

            if (rDay === todayKey) {
                if (isSuccess) {
                    dailySuccessAmount += amt;
                    dailySuccessCount += 1;
                } else if (isFailed) {
                    dailyFailedCount += 1;
                }
            }

            if (rMonth === monthKey) {
                if (isSuccess) {
                    monthlySuccessAmount += amt;
                    monthlySuccessCount += 1;
                } else if (isFailed) {
                    monthlyFailedCount += 1;
                }
            }
        }

        return res.json({
            success: true,
            summary: {
                today_label_th: new Date().toLocaleDateString('th-TH', {
                    timeZone: tz,
                    dateStyle: 'full'
                }),
                month_label_th: new Date().toLocaleDateString('th-TH', {
                    timeZone: tz,
                    year: 'numeric',
                    month: 'long'
                }),
                daily_success_amount: dailySuccessAmount,
                daily_success_count: dailySuccessCount,
                daily_failed_count: dailyFailedCount,
                monthly_success_amount: monthlySuccessAmount,
                monthly_success_count: monthlySuccessCount,
                monthly_failed_count: monthlyFailedCount
            },
            verifications: rows
        });
    } catch (err) {
        console.error('[RECON-API-01] Bank Summary Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [RECON-API-02] POST /api/payment-methods/verifications — ผู้ใช้/แอดมินส่งยอดโอน + สลิปรอตรวจสอบ
// -------------------------------------------------------------------------
app.post('/api/payment-methods/verifications', async (req, res) => {
    const {
        bank_account_id,
        target_account_id = null,
        receipt_no = null,
        tx_category = 'PACKAGE',
        claimed_amount = 0,
        transfer_date_th = '',
        slip_url = '',
        slip_note = ''
    } = req.body;

    if (!bank_account_id || Number(claimed_amount || 0) <= 0) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุบัญชีธนาคารและยอดเงินที่โอน' });
    }

    const client = await pgPool.connect();
    try {
        const r = await client.query(`
            INSERT INTO bank_incoming_verifications (
                bank_account_id, target_account_id, receipt_no, tx_category,
                claimed_amount, transfer_date_th, slip_url, slip_note, verification_status
            )
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, 'PENDING')
            RETURNING *
        `, [
            String(bank_account_id),
            target_account_id || null,
            receipt_no || null,
            tx_category,
            Number(claimed_amount),
            transfer_date_th || null,
            slip_url || null,
            slip_note || null
        ]);

        return res.json({ success: true, verification: r.rows[0] });
    } catch (err) {
        console.error('[RECON-API-02] Create Verification Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [RECON-API-03] POST /api/super-admin/verifications/:id/review — คีย์กระทบยอด เทียบสลิป อนุมัติเข้ากระเป๋า & ปรับสถานะชำระเงิน
// -------------------------------------------------------------------------
app.post('/api/super-admin/verifications/:id/review', async (req, res) => {
    const verificationId = String(req.params.id || '').trim();
    const {
        decision, // 'APPROVED' | 'REJECTED' | 'FAILED'
        matched_amount,
        slip_note = '',
        verified_by = null
    } = req.body;

    const normDecision = String(decision || '').toUpperCase();
    if (!['APPROVED', 'REJECTED', 'FAILED'].includes(normDecision)) {
        return res.status(400).json({ success: false, message: 'สถานะการตรวจไม่ถูกต้อง' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const vRes = await client.query(`
            SELECT * FROM bank_incoming_verifications WHERE verification_id::text = $1::text FOR UPDATE
        `, [verificationId]);

        if (vRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบรายการตรวจสอบยอดเงิน' });
        }

        const item = vRes.rows[0];
        const finalMatched = matched_amount !== undefined && matched_amount !== ''
            ? Number(matched_amount)
            : Number(item.claimed_amount || 0);

        // [3.1] อัปเดตสถานะการกระทบยอด
        const updRes = await client.query(`
            UPDATE bank_incoming_verifications
            SET
                verification_status = $1,
                matched_amount = $2,
                slip_note = COALESCE(NULLIF($3, ''), slip_note),
                verified_by = $4,
                verified_at = NOW(),
                updated_at = NOW()
            WHERE verification_id::text = $5::text
            RETURNING *
        `, [normDecision, finalMatched, String(slip_note || '').trim(), verified_by || null, verificationId]);

        // [3.2] ถ้าอนุมัติ (APPROVED) -> เติมยอดเข้ากระเป๋าเงินหลักของผู้ใช้ (ถ้ามี target_account_id) และอัปเดตสถานะใบเสร็จเป็น PAID
        let creditedWallet = null;
        if (normDecision === 'APPROVED') {
            if (item.target_account_id && finalMatched > 0) {
                const wRes = await client.query(`
                    UPDATE wallets
                    SET balance = COALESCE(balance, 0) + $1, updated_at = NOW()
                    WHERE owner_account_id::text = $2::text
                    RETURNING *
                `, [finalMatched, String(item.target_account_id)]);
                creditedWallet = wRes.rows[0] || null;
            }

            if (item.receipt_no) {
                await client.query(`
                    UPDATE payment_receipts
                    SET payment_status = 'PAID', paid_at = NOW()
                    WHERE receipt_no = $1
                `, [item.receipt_no]);
            }
        } else if (item.receipt_no) {
            await client.query(`
                UPDATE payment_receipts
                SET payment_status = 'CANCELLED'
                WHERE receipt_no = $1
            `, [item.receipt_no]);
        }

        await client.query('COMMIT');
        return res.json({
            success: true,
            verification: updRes.rows[0],
            credited_wallet: creditedWallet
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[RECON-API-03] Review Verification Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [PAY-CH-01] GET /api/payment-channels — ดึงรายการช่องทางรับเงิน & QR ของระบบ
// -------------------------------------------------------------------------
app.get('/api/payment-channels', async (req, res) => {
    try {
        const includeInactive = String(req.query.include_inactive || 'false') === 'true';
        const whereSql = includeInactive ? '' : 'WHERE is_active = true';

        const result = await pgPool.query(`
            SELECT *
            FROM system_payment_channels
            ${whereSql}
            ORDER BY sort_order ASC, created_at ASC
        `);

        return res.json({
            success: true,
            channels: result.rows
        });
    } catch (err) {
        console.error('[PAY-CH-01] GET error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [PAY-CH-03] POST /api/upload-qr — อัปโหลดรูป QR (base64 dataURL) ขึ้น Cloudflare R2 ถาวร (payment-qr/)
// -------------------------------------------------------------------------
app.post('/api/upload-qr', async (req, res) => {
    try {
        const { S3Client: QrS3Client, PutObjectCommand: QrPutObjectCommand } = require('@aws-sdk/client-s3');
        const { data_url, file_name = 'qr.jpg' } = req.body || {};

        if (!data_url || typeof data_url !== 'string' || !data_url.startsWith('data:image/')) {
            return res.status(400).json({ success: false, message: 'ไฟล์รูปภาพไม่ถูกต้อง' });
        }

        const match = data_url.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
        if (!match) {
            return res.status(400).json({ success: false, message: 'รองรับเฉพาะไฟล์ JPG, PNG, WEBP' });
        }

        const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
        const contentType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
        const buffer = Buffer.from(match[2], 'base64');

        if (buffer.length > 3 * 1024 * 1024) {
            return res.status(400).json({ success: false, message: 'ขนาดรูป QR ต้องไม่เกิน 3MB' });
        }

        const accountId = process.env.CF_ACCOUNT_ID || process.env.R2_ACCOUNT_ID;
        const r2Endpoint =
            process.env.R2_ENDPOINT ||
            (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
        const bucketName = process.env.R2_BUCKET_NAME || 'banrao-media';
        const publicBaseUrl = String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');

        if (!r2Endpoint || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY || !publicBaseUrl) {
            return res.status(500).json({
                success: false,
                message: 'ตั้งค่าตัวแปร R2 บน Railway ไม่ครบ (CF_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_URL)'
            });
        }

        const qrR2 = new QrS3Client({
            region: 'auto',
            endpoint: r2Endpoint,
            credentials: {
                accessKeyId: process.env.R2_ACCESS_KEY_ID,
                secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
            }
        });

        const safeName = `qr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
        const objectKey = `payment-qr/${safeName}`;

        await qrR2.send(
            new QrPutObjectCommand({
                Bucket: bucketName,
                Key: objectKey,
                Body: buffer,
                ContentType: contentType
            })
        );

        const publicUrl = `${publicBaseUrl}/${objectKey}`;

        return res.json({
            success: true,
            url: publicUrl,
            key: objectKey,
            file_name
        });
    } catch (err) {
        console.error('[PAY-CH-03] Upload QR to R2 error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [PAY-CH-02] POST /api/payment-channels — เพิ่ม/อัปเดตช่องทางรับเงิน & QR ลงตาราง
// -------------------------------------------------------------------------
app.post('/api/payment-channels', async (req, res) => {
    const {
        channel_code,
        channel_name_th,
        owner_type = 'SYSTEM',
        receiver_name,
        bank_code = '',
        bank_name_th = '',
        account_number = '',
        promptpay_id = '',
        qr_image_url = '',
        annual_tx_warn_count = 350,
        annual_amount_warn_thb = 1800000,
        is_active = true,
        sort_order = 1
    } = req.body;

    if (!channel_name_th || !receiver_name) {
        return res.status(400).json({
            success: false,
            message: 'กรุณาระบุชื่อช่องทางรับเงินและชื่อผู้รับเงิน'
        });
    }

    try {
        const codeFinal =
            String(channel_code || '').trim() ||
            `CH_${Date.now().toString().slice(-6)}`;

        const result = await pgPool.query(`
            INSERT INTO system_payment_channels (
                channel_code, channel_name_th, owner_type, receiver_name,
                bank_code, bank_name_th, account_number, promptpay_id,
                qr_image_url, annual_tx_warn_count, annual_amount_warn_thb,
                is_active, sort_order, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
            ON CONFLICT (channel_code) DO UPDATE SET
                channel_name_th = EXCLUDED.channel_name_th,
                owner_type = EXCLUDED.owner_type,
                receiver_name = EXCLUDED.receiver_name,
                bank_code = EXCLUDED.bank_code,
                bank_name_th = EXCLUDED.bank_name_th,
                account_number = EXCLUDED.account_number,
                promptpay_id = EXCLUDED.promptpay_id,
                qr_image_url = EXCLUDED.qr_image_url,
                annual_tx_warn_count = EXCLUDED.annual_tx_warn_count,
                annual_amount_warn_thb = EXCLUDED.annual_amount_warn_thb,
                is_active = EXCLUDED.is_active,
                sort_order = EXCLUDED.sort_order,
                updated_at = NOW()
            RETURNING *
        `, [
            codeFinal,
            String(channel_name_th).trim(),
            String(owner_type || 'SYSTEM').toUpperCase(),
            String(receiver_name).trim(),
            String(bank_code || '').trim(),
            String(bank_name_th || '').trim(),
            String(account_number || '').trim(),
            String(promptpay_id || '').trim(),
            String(qr_image_url || '').trim(),
            Number(annual_tx_warn_count || 350),
            Number(annual_amount_warn_thb || 1800000),
            Boolean(is_active),
            Number(sort_order || 1)
        ]);

        return res.json({
            success: true,
            channel: result.rows[0]
        });
    } catch (err) {
        console.error('[PAY-CH-02] POST error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [COMPANY-01] GET /api/company-profile — ดึงข้อมูลผู้ออกใบกำกับภาษี (ตรงคอลัมน์จริง)
// -------------------------------------------------------------------------
app.get('/api/company-profile', async (req, res) => {
    const fallbackProfile = {
        company_name_th: 'ระบบชุมชนบ้านเรา (BAN RAO)',
        branch_name_th: 'สำนักงานใหญ่',
        branch_name: 'สำนักงานใหญ่',
        address_th: 'เลขที่ 99/9 หมู่ที่ 1 ตำบลในเมือง อำเภอเมือง จังหวัดกรุงเทพมหานคร 10100',
        address_full: 'เลขที่ 99/9 หมู่ที่ 1 ตำบลในเมือง อำเภอเมือง จังหวัดกรุงเทพมหานคร 10100',
        tax_id: '0-1055-69000-00-0',
        phone: '02-000-0000',
        email: 'support@banrao.life',
        vat_rate: 7,
        vat_mode: 'INCLUDED'
    };

    try {
        const result = await pgPool.query(`SELECT * FROM system_company_profile LIMIT 1`);
        if (result.rows.length === 0) {
            return res.json({ success: true, profile: fallbackProfile, company: fallbackProfile });
        }

        const r = result.rows[0];
        const branchVal = r.branch_name_th || r.branch_name || 'สำนักงานใหญ่';
        const addrVal = r.address_th || r.address_full || '';

        const normalized = {
            ...r,
            company_name_th: r.company_name_th || fallbackProfile.company_name_th,
            branch_name_th: branchVal,
            branch_name: branchVal,
            address_th: addrVal,
            address_full: addrVal,
            tax_id: r.tax_id || '',
            phone: r.phone || '',
            email: r.email || '',
            vat_rate: r.vat_rate ?? 7,
            vat_mode: r.vat_mode || 'INCLUDED'
        };

        return res.json({ success: true, profile: normalized, company: normalized });
    } catch (err) {
        console.error('[COMPANY-01] GET error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [COMPANY-02] PUT /api/admin/company-profile — อัปเดตข้อมูลผู้ออกใบกำกับภาษี
// -------------------------------------------------------------------------
app.put('/api/admin/company-profile', async (req, res) => {
    const body = req.body || {};
    const company_name_th = String(body.company_name_th || '').trim();
    const branch_name_th = String(body.branch_name_th || body.branch_name || 'สำนักงานใหญ่').trim();
    const address_th = String(body.address_th || body.address_full || '').trim();
    const tax_id = String(body.tax_id || '').trim();
    const phone = String(body.phone || '').trim();
    const email = String(body.email || '').trim();
    const safeVat = Number.isFinite(Number(body.vat_rate)) ? Number(body.vat_rate) : 7;

    if (!company_name_th || !address_th) {
        return res.status(400).json({
            success: false,
            message: 'กรุณาระบุชื่อผู้ออกใบกำกับภาษีและที่อยู่ให้ครบถ้วน'
        });
    }

    try {
        const existing = await pgPool.query(`SELECT ctid FROM system_company_profile LIMIT 1`);

        let saved;
        if (existing.rows.length > 0) {
            const upd = await pgPool.query(
                `UPDATE system_company_profile
                 SET company_name_th = $1,
                     branch_name_th = $2,
                     address_th = $3,
                     tax_id = $4,
                     phone = $5,
                     email = $6,
                     vat_rate = $7,
                     updated_at = NOW()
                 WHERE ctid = $8
                 RETURNING *`,
                [company_name_th, branch_name_th, address_th, tax_id, phone, email, safeVat, existing.rows[0].ctid]
            );
            saved = upd.rows[0];
        } else {
            const ins = await pgPool.query(
                `INSERT INTO system_company_profile (
                    company_name_th, branch_name_th, address_th, tax_id, phone, email, vat_rate
                ) VALUES ($1,$2,$3,$4,$5,$6,$7)
                RETURNING *`,
                [company_name_th, branch_name_th, address_th, tax_id, phone, email, safeVat]
            );
            saved = ins.rows[0];
        }

        return res.json({ success: true, profile: saved });
    } catch (err) {
        console.error('[COMPANY-02] PUT error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// -------------------------------------------------------------------------
// [COMP-02] POST /api/company-profile — อัปเดตข้อมูลบริษัท/เลขผู้เสียภาษี/VAT
// -------------------------------------------------------------------------
app.post('/api/company-profile', async (req, res) => {
    const {
        company_name_th,
        company_name_en = '',
        branch_name_th = 'สำนักงานใหญ่',
        tax_id,
        address_th,
        phone = '',
        email = '',
        vat_rate = 7.0,
        vat_mode = 'INCLUDED',
        receipt_prefix = 'BR-RCP'
    } = req.body || {};

    if (!company_name_th || !tax_id || !address_th) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกชื่อระบบ/บริษัท เลขผู้เสียภาษี และที่อยู่' });
    }

    try {
        const existing = await pgPool.query(`SELECT profile_id FROM system_company_profile ORDER BY profile_id ASC LIMIT 1`);
        let result;
        if (existing.rows.length > 0) {
            result = await pgPool.query(
                `UPDATE system_company_profile
                 SET company_name_th = $1, company_name_en = $2, branch_name_th = $3,
                     tax_id = $4, address_th = $5, phone = $6, email = $7,
                     vat_rate = $8, vat_mode = $9, receipt_prefix = $10, updated_at = NOW()
                 WHERE profile_id = $11
                 RETURNING *`,
                [company_name_th, company_name_en, branch_name_th, tax_id, address_th, phone, email, Number(vat_rate), vat_mode, receipt_prefix, existing.rows[0].profile_id]
            );
        } else {
            result = await pgPool.query(
                `INSERT INTO system_company_profile
                 (company_name_th, company_name_en, branch_name_th, tax_id, address_th, phone, email, vat_rate, vat_mode, receipt_prefix)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
                 RETURNING *`,
                [company_name_th, company_name_en, branch_name_th, tax_id, address_th, phone, email, Number(vat_rate), vat_mode, receipt_prefix]
            );
        }
        return res.json({ success: true, profile: result.rows[0] });
    } catch (err) {
        console.error('[COMP-02] POST error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// -------------------------------------------------------------------------
// [SLIP-01] POST /api/upload-slip — อัปโหลดรูปสลิปโอนเงินขึ้น Cloudflare R2 ถาวร (payment-slips/)
// -------------------------------------------------------------------------
app.post('/api/upload-slip', async (req, res) => {
    try {
        const { S3Client: SlipS3Client, PutObjectCommand: SlipPutObjectCommand } = require('@aws-sdk/client-s3');
        const { data_url, file_name = 'slip.jpg' } = req.body || {};

        if (!data_url || typeof data_url !== 'string' || !data_url.startsWith('data:image/')) {
            return res.status(400).json({ success: false, message: 'ไฟล์รูปสลิปไม่ถูกต้อง' });
        }

        const match = data_url.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
        if (!match) {
            return res.status(400).json({ success: false, message: 'รองรับเฉพาะไฟล์ JPG, PNG, WEBP' });
        }

        const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
        const contentType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
        const buffer = Buffer.from(match[2], 'base64');

        if (buffer.length > 5 * 1024 * 1024) {
            return res.status(400).json({ success: false, message: 'ขนาดรูปสลิปต้องไม่เกิน 5MB' });
        }

        const accountId = process.env.CF_ACCOUNT_ID || process.env.R2_ACCOUNT_ID;
        const r2Endpoint =
            process.env.R2_ENDPOINT ||
            (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
        const bucketName = process.env.R2_BUCKET_NAME || 'banrao-media';
        const publicBaseUrl = String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');

        if (!r2Endpoint || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY || !publicBaseUrl) {
            return res.status(500).json({
                success: false,
                message: 'ตั้งค่าตัวแปร R2 บน Railway ไม่ครบ (CF_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_URL)'
            });
        }

        const slipR2 = new SlipS3Client({
            region: 'auto',
            endpoint: r2Endpoint,
            credentials: {
                accessKeyId: process.env.R2_ACCESS_KEY_ID,
                secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
            }
        });

        const safeName = `slip-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
        const objectKey = `payment-slips/${safeName}`;

        await slipR2.send(
            new SlipPutObjectCommand({
                Bucket: bucketName,
                Key: objectKey,
                Body: buffer,
                ContentType: contentType
            })
        );

        return res.json({
            success: true,
            url: `${publicBaseUrl}/${objectKey}`,
            key: objectKey,
            file_name
        });
    } catch (err) {
        console.error('[SLIP-01] Upload slip to R2 error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [SLIP-02] POST /api/payment-slips — บันทึกข้อมูลแจ้งโอน (กัน NaN 100%)
// -------------------------------------------------------------------------
app.post('/api/payment-slips', async (req, res) => {
    const {
        qr_reference,
        tx_category = 'PACKAGE',
        payer_account_id,
        payer_name,
        channel_id,
        receiver_name,
        receiver_bank_name,
        receiver_account_number,
        amount,
        transfer_date,
        transfer_time_hms,
        slip_image_url,
        purpose_title
    } = req.body || {};

    if (!qr_reference || !transfer_date || !transfer_time_hms || !slip_image_url) {
        return res.status(400).json({
            success: false,
            message: 'กรุณาแนบสลิปและระบุวันที่/เวลาที่โอน (ชั่วโมง:นาที:วินาที) ให้ครบถ้วน'
        });
    }

    // แปลงเป็นตัวเลขเฉพาะกรณีที่เป็นตัวเลขล้วนเท่านั้น (กัน NaN)
    const safeChannelId =
        channel_id !== null && channel_id !== undefined && /^\d+$/.test(String(channel_id).trim())
            ? Number(channel_id)
            : null;
    const safeAmount = Number.isFinite(Number(amount)) ? Number(amount) : 0;

    try {
        const result = await pgPool.query(
            `INSERT INTO payment_slip_submissions (
                qr_reference, tx_category, payer_account_id, payer_name,
                channel_id, receiver_name, receiver_bank_name, receiver_account_number,
                amount, transfer_date, transfer_time_hms, slip_image_url, purpose_title, status
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'PENDING')
            RETURNING *`,
            [
                qr_reference,
                tx_category,
                payer_account_id || null,
                payer_name || null,
                safeChannelId,
                receiver_name || null,
                receiver_bank_name || null,
                receiver_account_number || null,
                safeAmount,
                transfer_date,
                transfer_time_hms,
                slip_image_url,
                purpose_title || null
            ]
        );
        return res.json({ success: true, submission: result.rows[0] });
    } catch (err) {
        console.error('[SLIP-02] Save payment slip error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [SLIP-03] GET /api/admin/payment-slips — ดึงรายการแจ้งโอน/สลิปให้แอดมินตรวจกระทบยอด
// -------------------------------------------------------------------------
app.get('/api/admin/payment-slips', async (req, res) => {
    const status = String(req.query.status || 'PENDING').toUpperCase();
    try {
        const result = await pgPool.query(
            status === 'ALL'
                ? `SELECT * FROM payment_slip_submissions ORDER BY created_at DESC LIMIT 200`
                : `SELECT * FROM payment_slip_submissions WHERE status = $1 ORDER BY created_at DESC LIMIT 200`,
            status === 'ALL' ? [] : [status]
        );
        return res.json({ success: true, submissions: result.rows });
    } catch (err) {
        console.error('[SLIP-03] GET admin slips error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [SLIP-04] POST /api/admin/payment-slips/:id/verify — แอดมินกดอนุมัติ (APPROVED) หรือปฏิเสธ (REJECTED)
// -------------------------------------------------------------------------
app.post('/api/admin/payment-slips/:id/verify', async (req, res) => {
    const submissionId = Number(req.params.id);
    const { action = 'APPROVED', admin_note = '', verified_by = 'ADMIN' } = req.body || {};
    const finalAction = String(action).toUpperCase() === 'REJECTED' ? 'REJECTED' : 'APPROVED';

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const subRes = await client.query(
            `UPDATE payment_slip_submissions
             SET status = $1, admin_note = $2, verified_by = $3, verified_at = NOW()
             WHERE submission_id = $4
             RETURNING *`,
            [finalAction, admin_note, verified_by, submissionId]
        );

        const slip = subRes.rows[0];
        if (!slip) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบรายการสลิปนี้' });
        }

        if (finalAction === 'APPROVED' && slip.tx_category === 'PACKAGE' && slip.payer_account_id) {
            await client.query(
                `UPDATE user_package_subscriptions
                 SET payment_status = 'PAID', updated_at = NOW()
                 WHERE account_id = $1 AND payment_status = 'PENDING'`,
                [slip.payer_account_id]
            );
        }

        await client.query('COMMIT');
        return res.json({ success: true, submission: slip });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[SLIP-04] Verify slip error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// -------------------------------------------------------------------------
// [RECON-01] POST /api/admin/payment-slips/:id/review-slip
// แอดมินฝั่งตรวจสลิป: ยืนยันสลิปถูกต้อง (SLIP_VERIFIED) หรือส่งกลับแก้ไขพร้อมมาร์คจุดผิด (NEED_FIX) หรือปฏิเสธ (REJECTED)
// -------------------------------------------------------------------------
app.post('/api/admin/payment-slips/:id/review-slip', async (req, res) => {
    const submissionId = Number(req.params.id);
    const {
        action, // 'SLIP_VERIFIED' | 'NEED_FIX' | 'REJECTED'
        wrong_fields = [], // เช่น ['slip_image', 'transfer_date', 'transfer_time', 'amount']
        admin_note = '',
        checked_by = 'ADMIN'
    } = req.body || {};

    const allowed = ['SLIP_VERIFIED', 'NEED_FIX', 'REJECTED'];
    const finalStatus = allowed.includes(String(action).toUpperCase())
        ? String(action).toUpperCase()
        : 'SLIP_VERIFIED';

    try {
        const result = await pgPool.query(
            `UPDATE payment_slip_submissions
             SET status = $1,
                 wrong_fields = $2::jsonb,
                 admin_note = $3,
                 slip_checked_by = $4,
                 slip_checked_at = NOW()
             WHERE submission_id = $5
             RETURNING *`,
            [
                finalStatus,
                JSON.stringify(finalStatus === 'NEED_FIX' ? wrong_fields : []),
                admin_note,
                checked_by,
                submissionId
            ]
        );

        if (!result.rows[0]) {
            return res.status(404).json({ success: false, message: 'ไม่พบรายการสลิปนี้' });
        }
        return res.json({ success: true, submission: result.rows[0] });
    } catch (err) {
        console.error('[RECON-01] Review slip error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [RECON-02] GET & POST /api/admin/bank-statements — แอดมินฝั่งบัญชีคีย์ยอดเงินเข้า Statement
// -------------------------------------------------------------------------
app.get('/api/admin/bank-statements', async (req, res) => {
    const status = String(req.query.status || 'ALL').toUpperCase();
    try {
        const result = await pgPool.query(
            status === 'ALL'
                ? `SELECT * FROM bank_statement_entries ORDER BY received_date DESC, received_time_hms DESC LIMIT 300`
                : `SELECT * FROM bank_statement_entries WHERE match_status = $1 ORDER BY received_date DESC, received_time_hms DESC LIMIT 300`,
            status === 'ALL' ? [] : [status]
        );
        return res.json({ success: true, statements: result.rows });
    } catch (err) {
        console.error('[RECON-02] GET statements error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});



app.post('/api/admin/bank-statements', async (req, res) => {
    const {
        channel_id,
        bank_name_th,
        account_number,
        amount,
        received_date,
        received_time_hms,
        note = '',
        entered_by = 'ACCOUNTING_ADMIN'
    } = req.body || {};

    if (!amount || !received_date || !received_time_hms) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุยอดเงิน วันที่ และเวลาเงินเข้าให้ครบถ้วน' });
    }

    const safeChannelId =
        channel_id !== null && channel_id !== undefined && /^\d+$/.test(String(channel_id).trim())
            ? Number(channel_id)
            : null;
    const safeAmount = Number.isFinite(Number(amount)) ? Number(amount) : 0;

    try {
        const result = await pgPool.query(
            `INSERT INTO bank_statement_entries (
                channel_id, bank_name_th, account_number, amount,
                received_date, received_time_hms, note, match_status, entered_by
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,'UNMATCHED',$8)
            RETURNING *`,
            [
                safeChannelId,
                bank_name_th || null,
                account_number || null,
                safeAmount,
                received_date,
                received_time_hms,
                note,
                entered_by
            ]
        );
        return res.json({ success: true, statement: result.rows[0] });
    } catch (err) {
        console.error('[RECON-02] POST statement error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// -------------------------------------------------------------------------
// [RECON-03] POST /api/admin/auto-reconcile — ฟังก์ชันกระทบยอดอัตโนมัติ (จับคู่สลิปที่ผ่านแล้วกับ Statement)
// เงื่อนไข: บัญชีตรงกัน + ยอดเงินตรงกัน + วันที่ตรงกัน + เวลาคลาดเคลื่อนไม่เกิน tolerance_sec (ค่าเริ่มต้น 60 วินาที)
// -------------------------------------------------------------------------
// -------------------------------------------------------------------------
// [RECON-03] POST /api/admin/auto-reconcile — กระทบยอดอัตโนมัติ (รองรับทั้งซื้อแพ็กเกจ Parkgate และเติมเงินเข้ากระเป๋า Wallet)
// เงื่อนไข: สลิปสถานะ SLIP_VERIFIED + ยอดเงินตรงกัน + วันที่ตรงกัน + เวลาคลาดเคลื่อนไม่เกิน tolerance_sec (60 วินาที)
// -------------------------------------------------------------------------
app.post('/api/admin/auto-reconcile', async (req, res) => {
    const toleranceSec = Number(req.body?.tolerance_sec ?? 60);
    const verifiedBy = req.body?.verified_by || 'AUTO_RECONCILE';

    // แปลงเวลา HH:MM:SS เป็นจำนวนวินาที เพื่อคำนวณส่วนต่างเวลาได้แม่นยำ
    const hmsToSeconds = (hms) => {
        const [h = 0, m = 0, s = 0] = String(hms || '00:00:00').split(':').map(Number);
        return h * 3600 + m * 60 + s;
    };

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. ดึงรายการสลิปที่แอดมินตรวจแล้ว (SLIP_VERIFIED) และยังไม่ได้จับคู่กับ Statement
        const slipsRes = await client.query(
            `SELECT *, TO_CHAR(transfer_date, 'YYYY-MM-DD') AS transfer_date_str
             FROM payment_slip_submissions
             WHERE status = 'SLIP_VERIFIED' AND matched_statement_id IS NULL
             ORDER BY transfer_date ASC, transfer_time_hms ASC`
        );

        // 2. ดึงรายการเงินเข้าบัญชีจริง (Statement) ที่ยังไม่ได้ถูกจับคู่ (UNMATCHED)
        const stmtsRes = await client.query(
            `SELECT *, TO_CHAR(received_date, 'YYYY-MM-DD') AS received_date_str
             FROM bank_statement_entries
             WHERE match_status = 'UNMATCHED'
             ORDER BY received_date ASC, received_time_hms ASC`
        );

        const availableStmts = [...stmtsRes.rows];
        const matchedPairs = [];

        // 3. วนลูปจับคู่สลิปกับ Statement ทีละรายการ
        for (const slip of slipsRes.rows) {
            const slipDate = slip.transfer_date_str;
            const slipSec = hmsToSeconds(slip.transfer_time_hms);
            const slipAmt = Number(slip.amount);

            const matchIdx = availableStmts.findIndex((st) => {
                const stDate = st.received_date_str;
                const stAmt = Number(st.amount);
                const sameChannel =
                    (!slip.channel_id || !st.channel_id) ||
                    Number(slip.channel_id) === Number(st.channel_id);
                const sameAmount = Math.abs(stAmt - slipAmt) < 0.01;
                const timeDiff = Math.abs(hmsToSeconds(st.received_time_hms) - slipSec);
                return sameChannel && stDate === slipDate && sameAmount && timeDiff <= toleranceSec;
            });

            if (matchIdx !== -1) {
                // ดึง Statement ที่จับคู่ได้ออกจากคิว เพื่อไม่ให้จับคู่ซ้ำกับสลิปอื่น
                const st = availableStmts.splice(matchIdx, 1)[0];

                // 4. อัปเดตสถานะสลิปเป็น APPROVED และผูกกับ statement_id
                await client.query(
                    `UPDATE payment_slip_submissions
                     SET status = 'APPROVED',
                         matched_statement_id = $1,
                         verified_by = $2,
                         verified_at = NOW()
                     WHERE submission_id = $3`,
                    [st.statement_id, verifiedBy, slip.submission_id]
                );

                // 5. อัปเดตสถานะ Statement เป็น MATCHED และผูกกับ submission_id
                await client.query(
                    `UPDATE bank_statement_entries
                     SET match_status = 'MATCHED',
                         matched_submission_id = $1
                     WHERE statement_id = $2`,
                    [slip.submission_id, st.statement_id]
                );

                // 6. ดำเนินการตามประเภทธุรกรรม (tx_category)
                if (slip.tx_category === 'PACKAGE' && slip.payer_account_id) {
                    // 6.1 กรณีซื้อแพ็กเกจ Parkgate: ปรับสถานะแพ็กเกจที่รอชำระเป็น PAID อัตโนมัติ
                    await client.query(
                        `UPDATE user_package_subscriptions
                         SET payment_status = 'PAID', updated_at = NOW()
                         WHERE account_id = $1 AND payment_status = 'PENDING'`,
                        [slip.payer_account_id]
                    );
                } else if (slip.tx_category === 'WALLET_TOPUP' && slip.payer_account_id) {
                    // 6.2 กรณีเติมเงินเข้ากระเป๋า (Wallet): ล็อกแถวกระเป๋าหลัก (FOR UPDATE) แล้วบวกยอดเงินเข้า
                    const wRes = await client.query(
                        `SELECT wallet_id, balance FROM wallets
                         WHERE account_id = $1
                         ORDER BY created_at ASC LIMIT 1
                         FOR UPDATE`,
                        [slip.payer_account_id]
                    );

                    if (wRes.rows.length > 0) {
                        const w = wRes.rows[0];
                        const beforeBal = Number(w.balance || 0);
                        const afterBal = Number((beforeBal + slipAmt).toFixed(2));

                        // อัปเดตยอดเงินคงเหลือในกระเป๋า
                        await client.query(
                            `UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2`,
                            [afterBal, w.wallet_id]
                        );

                        // บันทึกประวัติธุรกรรมแบบ Append-Only ลงตาราง wallet_transactions เพื่อตรวจสอบบัญชี
                        await client.query(
                            `INSERT INTO wallet_transactions (
                                tx_ref, wallet_id, account_id, tx_type, direction,
                                amount, balance_before, balance_after,
                                counterparty_name, note, status
                            ) VALUES ($1,$2,$3,'TOPUP','CREDIT',$4,$5,$6,$7,$8,'COMPLETED')`,
                            [
                                slip.qr_reference || `TOP-${Date.now()}`,
                                w.wallet_id,
                                slip.payer_account_id,
                                slipAmt,
                                beforeBal,
                                afterBal,
                                slip.receiver_bank_name || 'เติมเงินผ่าน QR Code',
                                `เติมเงินเข้ากระเป๋า (กระทบยอดสำเร็จ #${slip.submission_id})`
                            ]
                        );
                    }
                }

                // เก็บผลลัพธ์คู่ที่จับคู่สำเร็จไว้ส่งกลับให้หน้าหลังบ้านแสดงแจ้งเตือน
                matchedPairs.push({
                    submission_id: slip.submission_id,
                    statement_id: st.statement_id,
                    tx_category: slip.tx_category,
                    amount: slipAmt,
                    qr_reference: slip.qr_reference
                });
            }
        }

        await client.query('COMMIT');
        return res.json({
            success: true,
            matched_count: matchedPairs.length,
            unmatched_slips: slipsRes.rows.length - matchedPairs.length,
            matched_pairs: matchedPairs
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[RECON-03] Auto reconcile error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// -------------------------------------------------------------------------
// [RECON-04] GET /api/admin/reconcile-summary — สรุปยอดรายวัน / รายเดือน / รายปี
// -------------------------------------------------------------------------
app.get('/api/admin/reconcile-summary', async (req, res) => {
    const mode = String(req.query.mode || 'DAILY').toUpperCase(); // DAILY | MONTHLY | YEARLY
    const groupExpr =
        mode === 'YEARLY'
            ? `TO_CHAR(transfer_date, 'YYYY')`
            : mode === 'MONTHLY'
            ? `TO_CHAR(transfer_date, 'YYYY-MM')`
            : `TO_CHAR(transfer_date, 'YYYY-MM-DD')`;

    try {
        const result = await pgPool.query(`
            SELECT
                ${groupExpr} AS period_key,
                COUNT(*) AS total_count,
                COALESCE(SUM(amount), 0) AS total_amount,
                COUNT(*) FILTER (WHERE status = 'APPROVED') AS approved_count,
                COALESCE(SUM(amount) FILTER (WHERE status = 'APPROVED'), 0) AS approved_amount,
                COUNT(*) FILTER (WHERE status IN ('PENDING', 'RESUBMITTED', 'SLIP_VERIFIED')) AS pending_count,
                COALESCE(SUM(amount) FILTER (WHERE status IN ('PENDING', 'RESUBMITTED', 'SLIP_VERIFIED')), 0) AS pending_amount,
                COUNT(*) FILTER (WHERE status IN ('NEED_FIX', 'REJECTED')) AS failed_count,
                COALESCE(SUM(amount) FILTER (WHERE status IN ('NEED_FIX', 'REJECTED')), 0) AS failed_amount
            FROM payment_slip_submissions
            GROUP BY period_key
            ORDER BY period_key DESC
            LIMIT 60
        `);
        return res.json({ success: true, mode, rows: result.rows });
    } catch (err) {
        console.error('[RECON-04] Summary error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// -------------------------------------------------------------------------
// [NUMBER-03] POST /api/admin/premium-numbers/seed-batch — สร้างคลังเลขสวยเข้าตารางจำนวนมากอัตโนมัติ
// -------------------------------------------------------------------------
app.post('/api/admin/premium-numbers/seed-batch', async (req, res) => {
    const items = [];
    const add = (digits, tier, tier_label_th, pattern_note, price) => {
        if (/^\d{10}$/.test(digits)) {
            items.push({ public_code: `BR-${digits}`, digits_only: digits, tier, tier_label_th, pattern_note, price });
        }
    };

    // 1. VIP: ตองสิบ (1111111111 - 9999999999) + คู่เรียง + ตองเรียง
    for (let i = 1; i <= 9; i++) {
        add(String(i).repeat(10), 'VIP', 'เลข VIP', `เลข ${i} ล้วน 10 หลัก`, i === 8 || i === 9 ? 250000 : 150000);
    }
    for (let i = 1; i <= 5; i++) {
        const d = `${i}${i}${i + 1}${i + 1}${i + 2}${i + 2}${i + 3}${i + 3}${i + 4}${i + 4}`;
        add(d, 'VIP', 'เลข VIP', `เลขคู่เรียง ${i}${i}-${i + 4}${i + 4}`, 89000);
    }
    for (let i = 1; i <= 7; i++) {
        const d = `${i}${i}${i}${i + 1}${i + 1}${i + 1}${i + 2}${i + 2}${i + 2}9`;
        add(d, 'VIP', 'เลข VIP', `เลขตองเรียง ${i}${i}${i}-${i + 2}${i + 2}${i + 2}`, 79000);
    }

    // 2. SUPER_NICE (สวยมาก): สลับคู่ (1212121212, 8989898989...) และ ตองนำหน้า+ตองท้าย (111xxxx999)
    const nicePairs = ['12', '15', '19', '24', '36', '45', '56', '59', '65', '68', '78', '89', '95', '98'];
    for (const p of nicePairs) {
        add(p.repeat(5), 'SUPER_NICE', 'สวยมาก', `เลขสลับคู่ ${p} ซ้ำ 5 รอบ`, 39000);
    }
    for (let a = 1; a <= 9; a++) {
        for (let b = 8; b <= 9; b++) {
            if (a === b) continue;
            add(`${a}${a}${a}${b}${b}${b}${a}${a}${b}${b}`, 'SUPER_NICE', 'สวยมาก', `ตองนำหน้า ${a}${a}${a} สลับ ${b}${b}${b}`, 29000);
        }
    }

    // 3. NICE_TIER_2 (สวยรอง): เบิ้ลนำหน้า (11-99) + สลับคู่สวย
    for (let a = 1; a <= 9; a++) {
        add(`${a}${a}00${a}${a}00${a}${a}`, 'NICE_TIER_2', 'สวยรอง', `เบิ้ลนำหน้า ${a}${a} สลับ 00`, 15900);
        add(`${a}${a}8899${a}${a}88`, 'NICE_TIER_2', 'สวยรอง', `เบิ้ลนำหน้า ${a}${a} คู่มงคล 8899`, 14900);
        add(`${a}${a}123456${a}${a}`, 'NICE_TIER_2', 'สวยรอง', `เบิ้ลหัวท้าย ${a}${a} กลางเรียง`, 12900);
    }

    // 4. NICE (สวย): ตองนำหน้า (111-999) + เลขลงท้ายสวย
    for (let a = 1; a <= 9; a++) {
        add(`${a}${a}${a}0001689`, 'NICE', 'สวย', `ตองนำหน้า ${a}${a}${a} ลงท้าย 1689`, 5900);
        add(`${a}${a}${a}2026888`, 'NICE', 'สวย', `ตองนำหน้า ${a}${a}${a} ลงท้าย 888`, 4900);
        add(`${a}${a}${a}2026999`, 'NICE', 'สวย', `ตองนำหน้า ${a}${a}${a} ลงท้าย 999`, 5500);
    }

    // 5. LUCKY (เลขมงคล): ชุดเลขมงคล 4289, 6395, 168, 789
    const luckyPrefixes = ['19', '24', '45', '56', '59', '65', '78', '89', '95', '99'];
    for (const lp of luckyPrefixes) {
        add(`${lp}20264289`, 'LUCKY', 'เลขมงคล', `นำหน้า ${lp} ลงท้ายมังกร 4289`, 2999);
        add(`${lp}20266395`, 'LUCKY', 'เลขมงคล', `นำหน้า ${lp} ลงท้ายเสน่ห์ 6395`, 2599);
        add(`${lp}20261689`, 'LUCKY', 'เลขมงคล', `นำหน้า ${lp} ลงท้ายฮกลกซิ่ว 1689`, 2999);
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        let inserted = 0;
        for (const it of items) {
            // ข้ามเลขที่มีคนใช้งานอยู่ใน wallets แล้ว
            const used = await client.query(`SELECT 1 FROM wallets WHERE public_code = $1 LIMIT 1`, [it.public_code]);
            if (used.rows.length > 0) continue;

            const r = await client.query(
                `INSERT INTO premium_account_numbers (
                    public_code, digits_only, tier, tier_label_th, pattern_note, price
                ) VALUES ($1,$2,$3,$4,$5,$6)
                ON CONFLICT (digits_only) DO NOTHING`,
                [it.public_code, it.digits_only, it.tier, it.tier_label_th, it.pattern_note, it.price]
            );
            inserted += r.rowCount;
        }
        await client.query('COMMIT');
        return res.json({ success: true, total_generated: items.length, newly_inserted: inserted });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[NUMBER-03] seed-batch error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// [SECURITY-PIN] ระบบรหัส PIN 6 หลัก (scrypt + salt) สำหรับยืนยันธุรกรรมและอนุมัติ
// =========================================================================
function hashPin(pin, salt) {
    return crypto.scryptSync(String(pin), String(salt), 64).toString('hex');
}

async function verifyUserPin(clientOrPool, accountId, pin) {
    if (!/^\d{6}$/.test(String(pin || ''))) {
        return { ok: false, message: 'กรุณากรอกรหัส PIN ตัวเลข 6 หลัก' };
    }
    const res = await clientOrPool.query(
        `SELECT * FROM user_security_pins WHERE account_id = $1`,
        [accountId]
    );
    if (res.rows.length === 0) {
        return { ok: false, code: 'NO_PIN', message: 'คุณยังไม่ได้ตั้งรหัส PIN 6 หลัก กรุณาตั้งรหัสก่อนทำรายการ' };
    }
    const row = res.rows[0];
    if (row.locked_until && new Date(row.locked_until) > new Date()) {
        return { ok: false, message: 'รหัส PIN ถูกล็อกชั่วคราวเนื่องจากกรอกผิดหลายครั้ง กรุณารอ 15 นาที' };
    }
    const computed = hashPin(pin, row.pin_salt);
    if (computed !== row.pin_hash) {
        const nextFail = Number(row.failed_attempts || 0) + 1;
        const lockSql = nextFail >= 5 ? `, locked_until = NOW() + INTERVAL '15 minutes'` : '';
        await clientOrPool.query(
            `UPDATE user_security_pins SET failed_attempts = $1 ${lockSql}, updated_at = NOW() WHERE account_id = $2`,
            [nextFail, accountId]
        );
        return { ok: false, message: `รหัส PIN ไม่ถูกต้อง (ผิดครั้งที่ ${nextFail}/5)` };
    }
    if (row.failed_attempts > 0) {
        await clientOrPool.query(
            `UPDATE user_security_pins SET failed_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE account_id = $1`,
            [accountId]
        );
    }
    return { ok: true };
}

app.get('/api/security/pin-status', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    if (!accountId) return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    try {
        const r = await pgPool.query(`SELECT account_id FROM user_security_pins WHERE account_id = $1`, [accountId]);
        return res.json({ success: true, has_pin: r.rows.length > 0 });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/security/pin-set', async (req, res) => {
    const { account_id, pin, old_pin } = req.body || {};
    if (!account_id || !/^\d{6}$/.test(String(pin || ''))) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุรหัส PIN เป็นตัวเลข 6 หลัก' });
    }
    try {
        const existing = await pgPool.query(`SELECT account_id FROM user_security_pins WHERE account_id = $1`, [account_id]);
        if (existing.rows.length > 0) {
            const check = await verifyUserPin(pgPool, account_id, old_pin);
            if (!check.ok) return res.status(400).json({ success: false, message: `รหัส PIN เดิมไม่ถูกต้อง: ${check.message}` });
        }
        const salt = crypto.randomBytes(16).toString('hex');
        const hashed = hashPin(pin, salt);
        await pgPool.query(
            `INSERT INTO user_security_pins (account_id, pin_salt, pin_hash, failed_attempts, locked_until, updated_at)
             VALUES ($1, $2, $3, 0, NULL, NOW())
             ON CONFLICT (account_id) DO UPDATE
             SET pin_salt = EXCLUDED.pin_salt, pin_hash = EXCLUDED.pin_hash, failed_attempts = 0, locked_until = NULL, updated_at = NOW()`,
            [account_id, salt, hashed]
        );
        return res.json({ success: true, message: 'บันทึกรหัส PIN 6 หลักเรียบร้อยแล้ว' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/wallets/my-all', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    if (!accountId) return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    try {
        const result = await pgPool.query(
            `SELECT w.*,
                    COALESCE(wm.role, 'OWNER') AS my_role,
                    (SELECT COUNT(*)::int FROM wallet_approval_requests r
                     WHERE r.wallet_id::text = w.wallet_id::text AND r.status = 'PENDING_APPROVAL') AS pending_count
             FROM wallets w
             LEFT JOIN wallet_members wm
               ON wm.wallet_id::text = w.wallet_id::text
              AND wm.account_id::text = $1::text
              AND wm.status = 'ACTIVE'
             WHERE (w.account_id::text = $1::text OR wm.account_id::text = $1::text)
               AND COALESCE(w.status, 'ACTIVE') != 'INACTIVE'
             ORDER BY CASE WHEN w.owner_type = 'PERSONAL' THEN 0 ELSE 1 END, w.created_at ASC`,
            [accountId]
        );

        // แจกรหัส 10 หลัก (BR-XXXXXXXXXX) อัตโนมัติให้กระเป๋าที่ยังไม่มีรหัสหรือยังเป็น 8 หลัก
        for (const w of result.rows) {
            if (!w.public_code || w.public_code.length !== 13) {
                const newCode = await generateSafeNormalPublicCode();
                await pgPool.query(
                    `UPDATE wallets SET public_code = $1 WHERE wallet_id::text = $2::text`,
                    [newCode, String(w.wallet_id)]
                );
                w.public_code = newCode;
            }
        }
        return res.json({ success: true, wallets: result.rows });
    } catch (err) {
        console.error('[WALLET-GROUP] my-all error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


app.post('/api/wallets/create-group', async (req, res) => {
    const {
        account_id,
        creator_name = 'ผู้สร้างกลุ่ม',
        wallet_name,
        owner_type = 'SHOP',       // 'SHOP' | 'BUSINESS' | 'COMMITTEE'
        required_approvals = 1,    // 1 | 2 | 3
        logo_url = null            // URL รูปโลโก้บน Cloudflare R2
    } = req.body || {};

    if (!account_id || !String(wallet_name || '').trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อกระเป๋า/ชื่อร้านค้า/ชื่อกลุ่ม' });
    }
    const reqApp = Math.min(3, Math.max(1, Number(required_approvals) || 1));
    const allowedTypes = ['SHOP', 'BUSINESS', 'COMMITTEE'];
    const safeType = allowedTypes.includes(owner_type) ? owner_type : 'SHOP';

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const newWalletId = crypto.randomUUID();
        const newCode = await generateSafeNormalPublicCode();

       const wIns = await client.query(
            `INSERT INTO wallets (
                wallet_id, account_id, owner_id, wallet_name, owner_type, balance, locked_balance,
                required_approvals, public_code, logo_url, status, created_at, updated_at
            ) VALUES ($1,$2,$2,$3,$4,0,0,$5,$6,$7,'ACTIVE',NOW(),NOW())
            RETURNING *`,
            [newWalletId, account_id, wallet_name.trim(), safeType, reqApp, newCode, logo_url]
        );

        await client.query(
            `INSERT INTO wallet_members (wallet_id, account_id, member_name, role, status, added_by)
             VALUES ($1,$2,$3,'OWNER','ACTIVE',$2)`,
            [newWalletId, account_id, creator_name]
        );

        await client.query('COMMIT');
        return res.json({ success: true, wallet: wIns.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[WALLET-GROUP] create-group error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// [WALLET-MEMBERS] จัดการรายชื่อกรรมการ (เพิ่มด้วยรหัส BR-XXXXXXXXXX / ปิด-เปิดสิทธิ์)
// =========================================================================
app.get('/api/wallets/:walletId/members', async (req, res) => {
    try {
        const r = await pgPool.query(
            `SELECT * FROM wallet_members WHERE wallet_id = $1 ORDER BY created_at ASC`,
            [req.params.walletId]
        );
        return res.json({ success: true, members: r.rows });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/wallets/:walletId/members', async (req, res) => {
    const { walletId } = req.params;
    const { added_by, member_public_code, role = 'APPROVER' } = req.body || {};
    if (!added_by || !member_public_code) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุรหัส Banrao ID ของกรรมการที่จะเพิ่ม' });
    }
    const safeRole = ['APPROVER', 'MAKER', 'VIEWER'].includes(role) ? role : 'APPROVER';
    try {
        // ตรวจว่าผู้เพิ่มเป็น OWNER
        const ownerCheck = await pgPool.query(
            `SELECT 1 FROM wallet_members WHERE wallet_id = $1 AND account_id = $2 AND role = 'OWNER' AND status = 'ACTIVE'`,
            [walletId, added_by]
        );
        if (ownerCheck.rows.length === 0) {
            return res.status(403).json({ success: false, message: 'เฉพาะเจ้าของกระเป๋า (OWNER) เท่านั้นที่เพิ่มกรรมการได้' });
        }

        // ค้นหา account_id จากรหัส BR-XXXXXXXXXX
        const targetRes = await pgPool.query(
            `SELECT account_id, wallet_name FROM wallets WHERE UPPER(public_code) = $1 LIMIT 1`,
            [String(member_public_code).trim().toUpperCase()]
        );
        if (targetRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบรหัส Banrao ID นี้ในระบบ' });
        }
        const target = targetRes.rows[0];

        const ins = await pgPool.query(
            `INSERT INTO wallet_members (wallet_id, account_id, member_name, role, status, added_by)
             VALUES ($1,$2,$3,$4,'ACTIVE',$5)
             ON CONFLICT (wallet_id, account_id) DO UPDATE
             SET role = EXCLUDED.role, status = 'ACTIVE'
             RETURNING *`,
            [walletId, target.account_id, target.wallet_name, safeRole, added_by]
        );
        return res.json({ success: true, member: ins.rows[0] });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// [WALLET-TRANSFER & MULTI-SIG] โอนทันที (1 คน) หรือ สร้างคำขอรออนุมัติ (2-3 คน ไม่พร้อมกัน)
// =========================================================================
app.get('/api/wallets/lookup', async (req, res) => {
    const code = String(req.query.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ success: false, message: 'กรุณาระบุรหัสบัญชี' });
    try {
        const result = await pgPool.query(
            `SELECT wallet_id, account_id, wallet_name, owner_type, public_code, logo_url
             FROM wallets WHERE UPPER(public_code) = $1 LIMIT 1`,
            [code]
        );
        if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'ไม่พบรหัสบัญชีนี้ในระบบ' });
        return res.json({ success: true, target: result.rows[0] });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/wallets/transfer', async (req, res) => {
    const {
        from_wallet_id,
        actor_account_id,
        actor_name = 'ผู้ทำรายการ',
        to_public_code,
        amount,
        tx_type = 'TRANSFER_OUT',
        note = '',
        attachment_url = null, // หลักฐาน/ใบแจ้งหนี้บน R2
        pin
    } = req.body || {};

    const transferAmt = Number(amount);
    if (!from_wallet_id || !actor_account_id || !to_public_code || !Number.isFinite(transferAmt) || transferAmt <= 0) {
        return res.status(400).json({ success: false, message: 'ข้อมูลการโอนไม่ครบถ้วน หรือยอดเงินไม่ถูกต้อง' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. ยืนยัน PIN 6 หลักของผู้ทำรายการ
        const pinCheck = await verifyUserPin(client, actor_account_id, pin);
        if (!pinCheck.ok) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, code: pinCheck.code, message: pinCheck.message });
        }

        // 2. ตรวจสิทธิ์ในกระเป๋าต้นทาง
        const memRes = await client.query(
            `SELECT role FROM wallet_members WHERE wallet_id = $1 AND account_id = $2 AND status = 'ACTIVE'`,
            [from_wallet_id, actor_account_id]
        );
        const myRole = memRes.rows[0]?.role;
        if (!myRole || myRole === 'VIEWER') {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'คุณไม่มีสิทธิ์ทำรายการโอนจากกระเป๋านี้' });
        }

        // 3. ล็อกกระเป๋าต้นทางและปลายทาง
        const fromRes = await client.query(`SELECT * FROM wallets WHERE wallet_id = $1 FOR UPDATE`, [from_wallet_id]);
        const toRes = await client.query(`SELECT * FROM wallets WHERE UPPER(public_code) = $1 FOR UPDATE`, [String(to_public_code).trim().toUpperCase()]);
        if (fromRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'ไม่พบกระเป๋าต้นทาง' }); }
        if (toRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'ไม่พบรหัสบัญชีปลายทาง' }); }

        const fromW = fromRes.rows[0];
        const toW = toRes.rows[0];
        if (String(fromW.wallet_id) === String(toW.wallet_id)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'ไม่สามารถโอนเข้ากระเป๋าเดิมได้' });
        }

        const availableBal = Number(fromW.balance || 0) - Number(fromW.locked_balance || 0);
        if (availableBal < transferAmt) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: `ยอดเงินที่ใช้ได้ไม่พอ (ใช้ได้ ฿${availableBal.toLocaleString()})` });
        }

        const reqApprovals = Number(fromW.required_approvals || 1);
        const canApprove = myRole === 'OWNER' || myRole === 'APPROVER';

        // กรณี A: อนุมัติ 1 คน และผู้ทำรายการมีสิทธิ์อนุมัติ -> ตัดเงินโอนทันที
        if (reqApprovals <= 1 && canApprove) {
            const fromBefore = Number(fromW.balance || 0);
            const fromAfter = Number((fromBefore - transferAmt).toFixed(2));
            const toBefore = Number(toW.balance || 0);
            const toAfter = Number((toBefore + transferAmt).toFixed(2));
            const baseRef = `TX-${Date.now().toString().slice(-8)}`;

            await client.query(`UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2`, [fromAfter, fromW.wallet_id]);
            await client.query(`UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2`, [toAfter, toW.wallet_id]);

            await client.query(
                `INSERT INTO wallet_transactions (tx_ref, wallet_id, account_id, tx_type, direction, amount, balance_before, balance_after, counterparty_code, counterparty_name, note, status)
                 VALUES ($1,$2,$3,$4,'DEBIT',$5,$6,$7,$8,$9,$10,'COMPLETED')`,
                [`${baseRef}-OUT`, fromW.wallet_id, actor_account_id, tx_type, transferAmt, fromBefore, fromAfter, toW.public_code, toW.wallet_name, note || 'โอนเงินในระบบ']
            );
            await client.query(
                `INSERT INTO wallet_transactions (tx_ref, wallet_id, account_id, tx_type, direction, amount, balance_before, balance_after, counterparty_code, counterparty_name, note, status)
                 VALUES ($1,$2,$3,'TRANSFER_IN','CREDIT',$4,$5,$6,$7,$8,$9,'COMPLETED')`,
                [`${baseRef}-IN`, toW.wallet_id, toW.account_id, transferAmt, toBefore, toAfter, fromW.public_code, fromW.wallet_name, note || 'รับโอนเงินในระบบ']
            );

            await client.query('COMMIT');
            return res.json({ success: true, mode: 'EXECUTED', tx_ref: baseRef, new_balance: fromAfter });
        }

        // กรณี B: ต้องอนุมัติ 2-3 คน (หรือ MAKER เป็นคนสร้าง) -> กันวงเงิน (locked_balance) และสร้างคำขอรออนุมัติ
        const nextLocked = Number((Number(fromW.locked_balance || 0) + transferAmt).toFixed(2));
        await client.query(`UPDATE wallets SET locked_balance = $1, updated_at = NOW() WHERE wallet_id = $2`, [nextLocked, fromW.wallet_id]);

        const reqRef = `REQ-${Date.now().toString().slice(-8)}`;
        const initApproved = canApprove ? 1 : 0;

        const reqIns = await client.query(
            `INSERT INTO wallet_approval_requests (
                request_ref, wallet_id, tx_type, to_public_code, to_wallet_name,
                amount, note, attachment_url, required_approvals, approved_count,
                status, created_by, created_by_name
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PENDING_APPROVAL',$11,$12)
            RETURNING *`,
            [reqRef, fromW.wallet_id, tx_type, toW.public_code, toW.wallet_name, transferAmt, note, attachment_url, reqApprovals, initApproved, actor_account_id, actor_name]
        );

        if (canApprove) {
            await client.query(
                `INSERT INTO wallet_approval_votes (request_id, approver_account_id, approver_name, decision)
                 VALUES ($1,$2,$3,'APPROVE')`,
                [reqIns.rows[0].request_id, actor_account_id, actor_name]
            );
        }

        await client.query('COMMIT');
        return res.json({
            success: true,
            mode: 'PENDING_APPROVAL',
            request: reqIns.rows[0],
            message: `สร้างคำขอโอนสำเร็จ (${initApproved}/${reqApprovals} เสียง) รอกรรมการท่านอื่นกดอนุมัติ`
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[WALLET-TRANSFER] error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ดึงรายการรออนุมัติของกระเป๋า + รายชื่อกรรมการที่โหวตแล้ว
app.get('/api/wallets/:walletId/approvals', async (req, res) => {
    try {
        const reqs = await pgPool.query(
            `SELECT r.*,
                    COALESCE(
                        (SELECT json_agg(json_build_object(
                            'approver_account_id', v.approver_account_id,
                            'approver_name', v.approver_name,
                            'decision', v.decision,
                            'reject_reason', v.reject_reason,
                            'voted_at', v.voted_at
                        ) ORDER BY v.voted_at ASC)
                        FROM wallet_approval_votes v WHERE v.request_id = r.request_id), '[]'::json
                    ) AS votes
             FROM wallet_approval_requests r
             WHERE r.wallet_id = $1
             ORDER BY CASE WHEN r.status = 'PENDING_APPROVAL' THEN 0 ELSE 1 END, r.created_at DESC
             LIMIT 50`,
            [req.params.walletId]
        );
        return res.json({ success: true, requests: reqs.rows });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// กรรมการกดอนุมัติหรือปฏิเสธ (ไม่พร้อมกันได้ — ครบจำนวนปุ๊บโอนอัตโนมัติ)
app.post('/api/wallets/approvals/:requestId/vote', async (req, res) => {
    const { requestId } = req.params;
    const { approver_account_id, approver_name = 'กรรมการ', decision = 'APPROVE', reject_reason = '', pin } = req.body || {};

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const pinCheck = await verifyUserPin(client, approver_account_id, pin);
        if (!pinCheck.ok) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, code: pinCheck.code, message: pinCheck.message });
        }

        const rRes = await client.query(
            `SELECT * FROM wallet_approval_requests WHERE request_id = $1 FOR UPDATE`,
            [requestId]
        );
        if (rRes.rows.length === 0 || rRes.rows[0].status !== 'PENDING_APPROVAL') {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'คำขอนี้ถูกดำเนินการไปแล้วหรือไม่อยู่ในสถานะรออนุมัติ' });
        }
        const reqRow = rRes.rows[0];

        // ตรวจสิทธิ์กรรมการ
        const memRes = await client.query(
            `SELECT role FROM wallet_members WHERE wallet_id = $1 AND account_id = $2 AND status = 'ACTIVE'`,
            [reqRow.wallet_id, approver_account_id]
        );
        const role = memRes.rows[0]?.role;
        if (role !== 'OWNER' && role !== 'APPROVER') {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'คุณไม่มีสิทธิ์อนุมัติรายการของกระเป๋านี้' });
        }

        // บันทึกโหวต (UNIQUE กันกดซ้ำ)
        await client.query(
            `INSERT INTO wallet_approval_votes (request_id, approver_account_id, approver_name, decision, reject_reason)
             VALUES ($1,$2,$3,$4,$5)`,
            [requestId, approver_account_id, approver_name, decision === 'REJECT' ? 'REJECT' : 'APPROVE', reject_reason]
        );

        const fromWRes = await client.query(`SELECT * FROM wallets WHERE wallet_id = $1 FOR UPDATE`, [reqRow.wallet_id]);
        const fromW = fromWRes.rows[0];
        const amt = Number(reqRow.amount);

        // กรณีปฏิเสธ -> คืนวงเงิน locked_balance ทันที
        if (decision === 'REJECT') {
            const nextLocked = Math.max(0, Number((Number(fromW.locked_balance || 0) - amt).toFixed(2)));
            await client.query(`UPDATE wallets SET locked_balance = $1, updated_at = NOW() WHERE wallet_id = $2`, [nextLocked, fromW.wallet_id]);
            await client.query(`UPDATE wallet_approval_requests SET status = 'REJECTED', updated_at = NOW() WHERE request_id = $1`, [requestId]);
            await client.query('COMMIT');
            return res.json({ success: true, status: 'REJECTED', message: 'ปฏิเสธคำขอและคืนวงเงินเข้ากระเป๋าเรียบร้อยแล้ว' });
        }

        // กรณีอนุมัติ -> เพิ่มเสียง และเช็กว่าครบเกณฑ์หรือยัง
        const nextApproved = Number(reqRow.approved_count || 0) + 1;
        if (nextApproved < Number(reqRow.required_approvals)) {
            await client.query(
                `UPDATE wallet_approval_requests SET approved_count = $1, updated_at = NOW() WHERE request_id = $2`,
                [nextApproved, requestId]
            );
            await client.query('COMMIT');
            return res.json({
                success: true,
                status: 'PENDING_APPROVAL',
                approved_count: nextApproved,
                message: `บันทึกการอนุมัติสำเร็จ (${nextApproved}/${reqRow.required_approvals} เสียง)`
            });
        }

        // เสียงครบแล้ว -> ตัดเงินจริง โอนเข้าปลายทาง ปลด locked_balance และลง Ledger
        const toWRes = await client.query(`SELECT * FROM wallets WHERE UPPER(public_code) = $1 FOR UPDATE`, [reqRow.to_public_code.toUpperCase()]);
        if (toWRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบกระเป๋าปลายทาง' });
        }
        const toW = toWRes.rows[0];

        const fromBefore = Number(fromW.balance || 0);
        const fromAfter = Number((fromBefore - amt).toFixed(2));
        const nextLocked = Math.max(0, Number((Number(fromW.locked_balance || 0) - amt).toFixed(2)));
        const toBefore = Number(toW.balance || 0);
        const toAfter = Number((toBefore + amt).toFixed(2));
        const baseRef = `TX-${Date.now().toString().slice(-8)}`;

        await client.query(`UPDATE wallets SET balance = $1, locked_balance = $2, updated_at = NOW() WHERE wallet_id = $3`, [fromAfter, nextLocked, fromW.wallet_id]);
        await client.query(`UPDATE wallets SET balance = $1, updated_at = NOW() WHERE wallet_id = $2`, [toAfter, toW.wallet_id]);

        await client.query(
            `UPDATE wallet_approval_requests
             SET approved_count = $1, status = 'EXECUTED', executed_tx_ref = $2, updated_at = NOW()
             WHERE request_id = $3`,
            [nextApproved, baseRef, requestId]
        );

        await client.query(
            `INSERT INTO wallet_transactions (tx_ref, wallet_id, account_id, tx_type, direction, amount, balance_before, balance_after, counterparty_code, counterparty_name, note, request_id, status)
             VALUES ($1,$2,$3,$4,'DEBIT',$5,$6,$7,$8,$9,$10,$11,'COMPLETED')`,
            [`${baseRef}-OUT`, fromW.wallet_id, approver_account_id, reqRow.tx_type, amt, fromBefore, fromAfter, toW.public_code, toW.wallet_name, `${reqRow.note || 'โอนอนุมัติกลุ่ม'} (ครบ ${nextApproved} เสียง)`, requestId]
        );
        await client.query(
            `INSERT INTO wallet_transactions (tx_ref, wallet_id, account_id, tx_type, direction, amount, balance_before, balance_after, counterparty_code, counterparty_name, note, request_id, status)
             VALUES ($1,$2,$3,'TRANSFER_IN','CREDIT',$4,$5,$6,$7,$8,$9,$10,'COMPLETED')`,
            [`${baseRef}-IN`, toW.wallet_id, toW.account_id, amt, toBefore, toAfter, fromW.public_code, fromW.wallet_name, reqRow.note || 'รับโอนจากบัญชีกลุ่ม', requestId]
        );

        await client.query('COMMIT');
        return res.json({
            success: true,
            status: 'EXECUTED',
            tx_ref: baseRef,
            message: `อนุมัติครบ ${nextApproved}/${reqRow.required_approvals} เสียง! ระบบโอนเงินสำเร็จแล้ว`
        });
    } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505') {
            return res.status(400).json({ success: false, message: 'คุณได้กดอนุมัติรายการนี้ไปแล้ว' });
        }
        console.error('[WALLET-VOTE] error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ดึงประวัติธุรกรรมตาม wallet_id
app.get('/api/wallets/transactions', async (req, res) => {
    const walletId = String(req.query.wallet_id || '').trim();
    const accountId = String(req.query.account_id || '').trim();
    try {
        const result = walletId
            ? await pgPool.query(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 ORDER BY created_at DESC LIMIT 100`, [walletId])
            : await pgPool.query(`SELECT * FROM wallet_transactions WHERE account_id = $1 ORDER BY created_at DESC LIMIT 100`, [accountId]);
        return res.json({ success: true, transactions: result.rows });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});



// =========================================================================
// [LEGAL-01] GET /api/legal/wallet-opening-status — เช็กว่าผู้ใช้ขอเปิดบัญชีแล้วหรือยัง + ดึงเอกสารกฎหมายล่าสุด
// =========================================================================
app.get('/api/legal/wallet-opening-status', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    if (!accountId) return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    try {
        const [consentRes, docRes] = await Promise.all([
            pgPool.query(`SELECT * FROM wallet_opening_consents WHERE account_id = $1 LIMIT 1`, [accountId]),
            pgPool.query(
                `SELECT * FROM legal_documents
                 WHERE doc_code = 'WALLET_OPENING_TERMS' AND is_active = TRUE
                 ORDER BY doc_id DESC LIMIT 1`
            )
        ]);
        return res.json({
            success: true,
            has_consented: consentRes.rows.length > 0,
            consent: consentRes.rows[0] || null,
            document: docRes.rows[0] || null
        });
    } catch (err) {
        console.error('[LEGAL-01] error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// [LEGAL-02] POST /api/legal/wallet-opening-consent — ยื่นคำขอเปิดบัญชี + สร้างกระเป๋าอัตโนมัติ + อนุมัติโดยแผนกการตลาด
// =========================================================================
app.post('/api/legal/wallet-opening-consent', async (req, res) => {
    const { account_id, applicant_name = '', accepted_terms = false, pin } = req.body || {};
    if (!account_id || !accepted_terms) {
        return res.status(400).json({ success: false, message: 'กรุณาติ๊กยอมรับเงื่อนไขการขอเปิดบัญชีก่อนยืนยัน' });
    }
    if (!/^\d{6}$/.test(String(pin || ''))) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส PIN ตัวเลข 6 หลักเพื่อยืนยันตัวตน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1. บันทึกหรือตรวจสอบรหัส PIN 6 หลัก
        const existingPin = await client.query(
            `SELECT account_id FROM user_security_pins WHERE account_id::text = $1::text`,
            [account_id]
        );
        if (existingPin.rows.length === 0) {
            const salt = crypto.randomBytes(16).toString('hex');
            const hashed = hashPin(pin, salt);
            const encryptedVault = typeof encryptPinForVault === 'function' ? encryptPinForVault(pin) : null;
            await client.query(
                `INSERT INTO user_security_pins (account_id, pin_salt, pin_hash, pin_encrypted, failed_attempts, updated_at)
                 VALUES ($1, $2, $3, $4, 0, NOW())`,
                [account_id, salt, hashed, encryptedVault]
            );
        } else {
            const pinCheck = await verifyUserPin(client, account_id, pin);
            if (!pinCheck.ok) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: pinCheck.message });
            }
        }

        // 2. ดึงเอกสารทางกฎหมายเวอร์ชันล่าสุด
        const docRes = await client.query(
            `SELECT doc_id, version FROM legal_documents
             WHERE doc_code = 'WALLET_OPENING_TERMS' AND is_active = TRUE
             ORDER BY doc_id DESC LIMIT 1`
        );
        const docId = docRes.rows[0]?.doc_id || null;
        const docVersion = docRes.rows[0]?.version || '1.0';

        // 3. บันทึกหลักฐานการขอเปิดบัญชี (Append-Only) + อนุมัติอัตโนมัติโดยแผนกการตลาด
        const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
        const ua = String(req.headers['user-agent'] || '').slice(0, 500);

        const ins = await client.query(
            `INSERT INTO wallet_opening_consents (
                account_id, applicant_name, doc_id, doc_version,
                accepted_terms, pin_verified, approval_status,
                approved_by_dept, approved_by_name, ip_address, user_agent
            ) VALUES ($1,$2,$3,$4,TRUE,TRUE,'AUTO_APPROVED','แผนกการตลาด (พนักงานดูแลลูกค้า)','ระบบอนุมัติอัตโนมัติ - แผนกการตลาด',$5,$6)
            ON CONFLICT (account_id) DO NOTHING
            RETURNING *`,
            [account_id, applicant_name, docId, docVersion, ip, ua]
        );

        // 4. เช็กว่ามีกระเป๋าส่วนตัวหรือยัง — ถ้ายังไม่มี ให้สร้างกระเป๋า + ออกรหัส 10 หลัก (BR-XXXXXXXXXX) อัตโนมัติทันที
        const existingWallet = await client.query(
            `SELECT wallet_id, public_code FROM wallets WHERE account_id::text = $1::text LIMIT 1`,
            [account_id]
        );

        let createdWallet = existingWallet.rows[0] || null;
        if (!createdWallet) {
            const newWalletId = `WLT-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
            const newCode = await generateSafeNormalPublicCode();
            const wIns = await client.query(
                `INSERT INTO wallets (
                    wallet_id, account_id, wallet_name, owner_type, balance, locked_balance,
                    required_approvals, public_code, status, created_at, updated_at
                ) VALUES ($1,$2,$3,'PERSONAL',0,0,1,$4,'ACTIVE',NOW(),NOW())
                RETURNING *`,
                [newWalletId, account_id, applicant_name || 'กระเป๋าเงินของฉัน', newCode]
            );
            createdWallet = wIns.rows[0];

            await client.query(
                `INSERT INTO wallet_members (wallet_id, account_id, member_name, role, status, added_by)
                 VALUES ($1,$2,$3,'OWNER','ACTIVE',$2)
                 ON CONFLICT (wallet_id, account_id) DO NOTHING`,
                [newWalletId, account_id, applicant_name || 'เจ้าของบัญชี']
            );
        }

        await client.query('COMMIT');
        return res.json({
            success: true,
            consent: ins.rows[0] || { account_id, approval_status: 'AUTO_APPROVED' },
            wallet: createdWallet,
            message: `อนุมัติเปิดบัญชีสำเร็จ! รหัสบัญชีของคุณคือ ${createdWallet.public_code} (อนุมัติอัตโนมัติโดยแผนกการตลาด)`
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[LEGAL-02] consent error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});



// =========================================================================
// [PIN-VAULT] ศูนย์รวมรหัส PIN ในหน้า Profile (ดูด้วยรูปดวงตา + ซิงก์เป็นรหัสเดียวกันทุกตาราง)
// =========================================================================
const PIN_VAULT_KEY = crypto
    .createHash('sha256')
    .update(process.env.PIN_VAULT_SECRET || 'banrao-secure-pin-vault-2026')
    .digest();

function encryptPinForVault(plainPin) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', PIN_VAULT_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(String(plainPin), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptPinFromVault(payload) {
    if (!payload || !String(payload).includes(':')) return null;
    try {
        const [ivHex, tagHex, encHex] = String(payload).split(':');
        const decipher = crypto.createDecipheriv('aes-256-gcm', PIN_VAULT_KEY, Buffer.from(ivHex, 'hex'));
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        const decrypted = Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]);
        return decrypted.toString('utf8');
    } catch {
        return null;
    }
}

// 1. ดึงสถานะรหัส PIN ทุกจุดของผู้ใช้งาน (ยังไม่เปิดเผยตัวเลข)
app.get('/api/profile/pins/summary', async (req, res) => {
    const accountId = String(req.query.account_id || '').trim();
    if (!accountId) return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    try {
        const [finRes, appRes, sigRes] = await Promise.all([
            pgPool.query(`SELECT account_id, updated_at, (pin_encrypted IS NOT NULL) AS can_reveal FROM user_security_pins WHERE account_id::text = $1::text`, [accountId]),
            pgPool.query(`SELECT pin_id, scope_level, pin_purpose, updated_at FROM sys_approval_pins WHERE account_id::text = $1::text AND COALESCE(is_active, TRUE) = TRUE`, [accountId]),
            pgPool.query(`SELECT 1 FROM user_e_signatures WHERE account_id::text = $1::text AND pin_hash IS NOT NULL LIMIT 1`, [accountId]).catch(() => ({ rows: [] }))
        ]);

        return res.json({
            success: true,
            items: [
                {
                    key: 'FINANCE',
                    label: 'รหัสการเงิน (กระเป๋าเงิน / โอนจ่าย / Multi-Sig)',
                    is_set: finRes.rows.length > 0,
                    can_reveal: Boolean(finRes.rows[0]?.can_reveal),
                    updated_at: finRes.rows[0]?.updated_at || null
                },
                {
                    key: 'APPROVAL',
                    label: `รหัสอนุมัติผู้นำชุมชน / ย้ายตำแหน่ง (${appRes.rows.length} รายการ)`,
                    is_set: appRes.rows.length > 0,
                    can_reveal: appRes.rows.length > 0,
                    updated_at: appRes.rows[0]?.updated_at || null
                },
                {
                    key: 'ESIGN',
                    label: 'รหัสลายเซ็นอิเล็กทรอนิกส์ (E-Signature)',
                    is_set: sigRes.rows.length > 0,
                    can_reveal: Boolean(finRes.rows[0]?.can_reveal),
                    updated_at: null
                }
            ]
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 2. กดรูปดวงตาดูรหัส (ต้องกรอกรหัสการเงินเพื่อปลดล็อก)
app.post('/api/profile/pins/reveal', async (req, res) => {
    const { account_id, finance_pin } = req.body || {};
    if (!account_id || !finance_pin) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส PIN การเงิน 6 หลัก' });
    }
    try {
        const check = await verifyUserPin(pgPool, account_id, finance_pin);
        if (!check.ok) return res.status(400).json({ success: false, message: check.message });

        const [finRes, appRes] = await Promise.all([
            pgPool.query(`SELECT pin_encrypted FROM user_security_pins WHERE account_id::text = $1::text`, [account_id]),
            pgPool.query(`SELECT pin_code, scope_level, pin_purpose FROM sys_approval_pins WHERE account_id::text = $1::text AND COALESCE(is_active, TRUE) = TRUE`, [account_id])
        ]);

        const financePlain = decryptPinFromVault(finRes.rows[0]?.pin_encrypted) || String(finance_pin);
        const approvalPlain = appRes.rows[0]?.pin_code || 'เข้ารหัสไว้ (กดตั้งเป็นรหัสเดียวกันเพื่อซิงก์)';

        return res.json({
            success: true,
            revealed: {
                FINANCE: financePlain,
                APPROVAL: approvalPlain,
                ESIGN: financePlain
            }
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 3. ตั้ง PIN เป็นรหัสเดียวกันทั้งหมด (อัปเดตทุกตารางในครั้งเดียว)
app.post('/api/profile/pins/sync-all', async (req, res) => {
    const { account_id, current_finance_pin, new_pin } = req.body || {};
    if (!account_id || !/^\d{6}$/.test(String(new_pin || ''))) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส PIN ใหม่เป็นตัวเลข 6 หลัก' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // ถ้าเคยตั้ง PIN การเงินไว้แล้ว ต้องยืนยันรหัสเดิมก่อน
        const existingFin = await client.query(`SELECT account_id FROM user_security_pins WHERE account_id::text = $1::text`, [account_id]);
        if (existingFin.rows.length > 0) {
            const check = await verifyUserPin(client, account_id, current_finance_pin);
            if (!check.ok) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: `รหัสการเงินเดิมไม่ถูกต้อง: ${check.message}` });
            }
        }

        const salt = crypto.randomBytes(16).toString('hex');
        const scryptHash = hashPin(new_pin, salt);
        const encryptedVault = encryptPinForVault(new_pin);

        // 1) อัปเดตตาราง user_security_pins (กระเป๋าเงิน + Multi-Sig)
        await client.query(
            `INSERT INTO user_security_pins (account_id, pin_salt, pin_hash, pin_encrypted, is_default_pin, failed_attempts, locked_until, updated_at)
             VALUES ($1, $2, $3, $4, FALSE, 0, NULL, NOW())
             ON CONFLICT (account_id) DO UPDATE
             SET pin_salt = EXCLUDED.pin_salt,
                 pin_hash = EXCLUDED.pin_hash,
                 pin_encrypted = EXCLUDED.pin_encrypted,
                 is_default_pin = FALSE,
                 failed_attempts = 0,
                 locked_until = NULL,
                 updated_at = NOW()`,
            [account_id, salt, scryptHash, encryptedVault]
        );

        // 2) อัปเดตตาราง sys_approval_pins (ผังผู้นำ / ย้ายตำแหน่ง)
        const appUpd = await client.query(
            `UPDATE sys_approval_pins
             SET pin_code = $1, pin_hash = $2, updated_at = NOW()
             WHERE account_id::text = $3::text`,
            [String(new_pin), scryptHash, account_id]
        );

        // 3) อัปเดตตาราง user_e_signatures (ลายเซ็นอิเล็กทรอนิกส์)
        let sigCount = 0;
        try {
            const sigUpd = await client.query(
                `UPDATE user_e_signatures SET pin_hash = $1 WHERE account_id::text = $2::text`,
                [scryptHash, account_id]
            );
            sigCount = sigUpd.rowCount;
        } catch {
            // ข้ามหากยังไม่มีแถวลายเซ็น
        }

        await client.query('COMMIT');
        return res.json({
            success: true,
            message: `ตั้งรหัส PIN เป็นชุดเดียวกันเรียบร้อยแล้ว! (อัปเดตการเงิน 1, ผู้นำ/ย้ายตำแหน่ง ${appUpd.rowCount}, ลายเซ็น ${sigCount})`
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[PIN-VAULT] sync-all error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// =========================================================================
// [ADMIN-LEGAL] จัดการเอกสารทางกฎหมาย & ดูทะเบียนหลักฐานการขอเปิดบัญชี
// =========================================================================

// 1. ดึงรายการเอกสารทางกฎหมายทุกเวอร์ชัน
app.get('/api/admin/legal/documents', async (req, res) => {
    try {
        const result = await pgPool.query(
            `SELECT * FROM legal_documents ORDER BY is_active DESC, doc_id DESC`
        );
        return res.json({ success: true, documents: result.rows });
    } catch (err) {
        console.error('[ADMIN-LEGAL] list docs error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 2. เพิ่มเอกสารทางกฎหมายเวอร์ชันใหม่ (Append-Only ไม่ลบฉบับเก่า)
app.post('/api/admin/legal/documents', async (req, res) => {
    const {
        doc_code = 'WALLET_OPENING_TERMS',
        version = '1.1',
        title_th,
        content_th,
        set_active = true,
        created_by = 'ADMIN'
    } = req.body || {};

    if (!String(title_th || '').trim() || !String(content_th || '').trim()) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกชื่อเอกสารและเนื้อหาข้อตกลงให้ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        if (set_active) {
            await client.query(
                `UPDATE legal_documents SET is_active = FALSE, updated_at = NOW() WHERE doc_code = $1`,
                [doc_code]
            );
        }
        const ins = await client.query(
            `INSERT INTO legal_documents (doc_code, version, title_th, content_th, is_active, created_by, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
             RETURNING *`,
            [doc_code, String(version).trim(), String(title_th).trim(), String(content_th).trim(), Boolean(set_active), created_by]
        );
        await client.query('COMMIT');
        return res.json({ success: true, document: ins.rows[0], message: 'บันทึกเอกสารทางกฎหมายเวอร์ชันใหม่เรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[ADMIN-LEGAL] create doc error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 3. สลับฉบับที่ใช้งานอยู่ (Soft Status Toggle)
app.patch('/api/admin/legal/documents/:docId/activate', async (req, res) => {
    const docId = Number(req.params.docId);
    if (!Number.isFinite(docId)) return res.status(400).json({ success: false, message: 'docId ไม่ถูกต้อง' });

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const target = await client.query(`SELECT doc_code FROM legal_documents WHERE doc_id = $1`, [docId]);
        if (target.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบเอกสารที่ระบุ' });
        }
        const docCode = target.rows[0].doc_code;
        await client.query(`UPDATE legal_documents SET is_active = FALSE, updated_at = NOW() WHERE doc_code = $1`, [docCode]);
        const upd = await client.query(
            `UPDATE legal_documents SET is_active = TRUE, updated_at = NOW() WHERE doc_id = $1 RETURNING *`,
            [docId]
        );
        await client.query('COMMIT');
        return res.json({ success: true, document: upd.rows[0], message: 'ตั้งเป็นฉบับใช้งานปัจจุบันเรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});



// 5. แก้ไขเนื้อหาเอกสาร (ทีละข้อย่อย หรือทั้งฉบับ) — บังคับยืนยันด้วยรหัส PIN 6 หลักของผู้ Login
app.patch('/api/admin/legal/documents/:docId', async (req, res) => {
    const docId = Number(req.params.docId);
    const { title_th, content_th, account_id, pin } = req.body || {};

    if (!Number.isFinite(docId)) {
        return res.status(400).json({ success: false, message: 'docId ไม่ถูกต้อง' });
    }
    if (!String(content_th || '').trim()) {
        return res.status(400).json({ success: false, message: 'เนื้อหาข้อตกลงต้องไม่ว่างเปล่า' });
    }
    if (!account_id) {
        return res.status(400).json({ success: false, message: 'ไม่พบรหัสผู้ใช้งาน (account_id) กรุณาเข้าสู่ระบบใหม่' });
    }
    if (!/^\d{6}$/.test(String(pin || ''))) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส PIN 6 หลักของผู้ Login เพื่อยืนยันการแก้ไข' });
    }

    const client = await pgPool.connect();
    try {
        // ตรวจสอบรหัส PIN 6 หลักของผู้ที่ Login อยู่
        const pinCheck = await verifyUserPin(client, account_id, pin);
        if (!pinCheck.ok) {
            return res.status(400).json({ success: false, message: `รหัส PIN ไม่ถูกต้อง: ${pinCheck.message}` });
        }

        const upd = await client.query(
            `UPDATE legal_documents
             SET title_th = COALESCE($1, title_th),
                 content_th = $2,
                 updated_at = NOW()
             WHERE doc_id = $3
             RETURNING *`,
            [title_th ? String(title_th).trim() : null, String(content_th).trim(), docId]
        );

        if (upd.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบเอกสารที่ต้องการแก้ไข' });
        }

        return res.json({
            success: true,
            document: upd.rows[0],
            message: 'บันทึกการแก้ไขข้อตกลงเรียบร้อยแล้ว (ยืนยันตัวตนด้วย PIN สำเร็จ)'
        });
    } catch (err) {
        console.error('[ADMIN-LEGAL] update doc error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 4. ดึงทะเบียนหลักฐานการขอเปิดบัญชีของลูกค้า (ค้นหาได้ตามชื่อ / Account ID / IP)
app.get('/api/admin/legal/consents', async (req, res) => {
    const q = String(req.query.q || '').trim();
    try {
        let sql = `
            SELECT c.*, d.title_th AS doc_title
            FROM wallet_opening_consents c
            LEFT JOIN legal_documents d ON d.doc_id = c.doc_id
        `;
        const params = [];
        if (q) {
            params.push(`%${q}%`);
            sql += ` WHERE c.applicant_name ILIKE $1 OR c.account_id::text ILIKE $1 OR c.ip_address ILIKE $1 `;
        }
        sql += ` ORDER BY c.accepted_at DESC LIMIT 300`;

        const result = await pgPool.query(sql, params);
        return res.json({ success: true, consents: result.rows });
    } catch (err) {
        console.error('[ADMIN-LEGAL] list consents error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});




// =========================================================================
// [ADMIN-PREMIUM-NUMBERS] จัดการคลังเลขสวย 10 หลัก (รองรับเพิ่มทีละหลายเลข)
// =========================================================================

// 1. ดึงรายการเลขสวยในคลังทั้งหมด
app.get('/api/admin/premium-numbers', async (req, res) => {
    const tier = String(req.query.tier || 'ALL').trim();
    const status = String(req.query.status || 'ALL').trim();
    const q = String(req.query.q || '').trim();
    try {
        const where = [];
        const params = [];
        if (tier && tier !== 'ALL') {
            params.push(tier);
            where.push(`tier = $${params.length}`);
        }
        if (status && status !== 'ALL') {
            params.push(status);
            where.push(`status = $${params.length}`);
        }
        if (q) {
            params.push(`%${q}%`);
            where.push(`public_code ILIKE $${params.length}`);
        }
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const listRes = await pgPool.query(
            `SELECT * FROM premium_account_numbers ${whereSql} ORDER BY created_at DESC LIMIT 300`,
            params
        );
        return res.json({ success: true, numbers: listRes.rows });
    } catch (err) {
        console.error('[ADMIN-PREMIUM] list error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 2. เพิ่มเลขสวยแบบกำหนดเอง (รองรับ 1 เลข หรือหลายเลขพร้อมกัน ราคาเดียวกัน)
app.post('/api/admin/premium-numbers', async (req, res) => {
    const { digits, tier = 'NICE', price = 199 } = req.body || {};
    const numPrice = Number(price);
    if (!Number.isFinite(numPrice) || numPrice < 0) {
        return res.status(400).json({ success: false, message: 'ราคาไม่ถูกต้อง' });
    }

    // แยกเลขด้วยขึ้นบรรทัดใหม่, ลูกน้ำ (,) หรือเว้นวรรค
    const rawTokens = String(digits || '')
        .split(/[\n,\s]+/)
        .map((t) => t.replace(/\D/g, ''))
        .filter(Boolean);

    if (rawTokens.length === 0) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกตัวเลข 10 หลักอย่างน้อย 1 เลข' });
    }

    const validCodes = [];
    const invalidTokens = [];
    for (const token of rawTokens) {
        if (token.length === 10) {
            validCodes.push(`BR-${token}`);
        } else {
            invalidTokens.push(token);
        }
    }

    if (validCodes.length === 0) {
        return res.status(400).json({
            success: false,
            message: `ไม่พบเลขที่ครบ 10 หลัก (${invalidTokens.slice(0, 3).join(', ')})`
        });
    }

    try {
        let inserted = 0;
        let duplicated = 0;
        for (const code of [...new Set(validCodes)]) {
            const ins = await pgPool.query(
                `INSERT INTO premium_account_numbers (public_code, tier, price, status, created_at)
                 VALUES ($1, $2, $3, 'AVAILABLE', NOW())
                 ON CONFLICT (public_code) DO NOTHING`,
                [code, tier, numPrice]
            );
            if (ins.rowCount > 0) inserted++;
            else duplicated++;
        }

        const notes = [];
        if (duplicated > 0) notes.push(`ซ้ำในคลัง ${duplicated} เลข`);
        if (invalidTokens.length > 0) notes.push(`ไม่ครบ 10 หลัก ${invalidTokens.length} รายการ`);

        return res.json({
            success: true,
            inserted,
            message: `เพิ่มเลขสวยเข้าคลังสำเร็จ ${inserted} เลข (ราคา ฿${numPrice.toLocaleString('th-TH')})${notes.length ? ` • ข้าม: ${notes.join(', ')}` : ''}`
        });
    } catch (err) {
        console.error('[ADMIN-PREMIUM] insert error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 3. สุ่มสร้างเลขสวยเข้าคลังเป็นชุด (Batch Generate ตามระดับ)
app.post('/api/admin/premium-numbers/generate-batch', async (req, res) => {
    const { tier = 'LUCKY', count = 20, price = 299 } = req.body || {};
    const qty = Math.min(Math.max(Number(count) || 10, 1), 100);
    const numPrice = Number(price) || 299;

    const randDigit = () => Math.floor(Math.random() * 10);
    const randNonZero = () => Math.floor(Math.random() * 9) + 1;
    const makePattern = (t) => {
        if (t === 'VIP') {
            const d = randNonZero();
            return `${randNonZero()}${randDigit()}${randDigit()}${randDigit()}${d}${d}${d}${d}${d}${d}`;
        }
        if (t === 'SUPER_NICE') {
            const d = randNonZero();
            return `${randNonZero()}${randDigit()}${randDigit()}${randDigit()}${randDigit()}${randDigit()}${d}${d}${d}${d}`;
        }
        if (t === 'NICE_TIER_2') {
            const a = randNonZero();
            const b = randNonZero();
            return `${randNonZero()}${randDigit()}${randDigit()}${randDigit()}${randDigit()}${randDigit()}${a}${a}${b}${b}`;
        }
        if (t === 'LUCKY') {
            const luckyEnds = ['789', '888', '999', '168', '456', '639', '289', '959'];
            const end = luckyEnds[Math.floor(Math.random() * luckyEnds.length)];
            let prefix = String(randNonZero());
            for (let i = 0; i < 6; i++) prefix += String(randDigit());
            return `${prefix}${end}`;
        }
        const d = randNonZero();
        let prefix = String(randNonZero());
        for (let i = 0; i < 6; i++) prefix += String(randDigit());
        return `${prefix}${d}${d}${d}`;
    };

    try {
        let inserted = 0;
        for (let i = 0; i < qty; i++) {
            const code = `BR-${makePattern(tier)}`;
            const r = await pgPool.query(
                `INSERT INTO premium_account_numbers (public_code, tier, price, status, created_at)
                 VALUES ($1, $2, $3, 'AVAILABLE', NOW())
                 ON CONFLICT (public_code) DO NOTHING`,
                [code, tier, numPrice]
            );
            inserted += r.rowCount;
        }
        return res.json({
            success: true,
            inserted,
            message: `สร้างเลขสวยระดับ ${tier} เข้าคลังสำเร็จ ${inserted} รายการ`
        });
    } catch (err) {
        console.error('[ADMIN-PREMIUM] batch error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 4. แก้ไขราคา / ระดับ / เปิด-ปิดการขาย (Soft Status Toggle)
app.patch('/api/admin/premium-numbers/:id', async (req, res) => {
    const id = Number(req.params.id);
    const { price, tier, status } = req.body || {};
    if (!Number.isFinite(id)) return res.status(400).json({ success: false, message: 'ID ไม่ถูกต้อง' });
    try {
        const upd = await pgPool.query(
            `UPDATE premium_account_numbers
             SET price = COALESCE($1, price),
                 tier = COALESCE($2, tier),
                 status = COALESCE($3, status)
             WHERE id = $4 AND status != 'SOLD'
             RETURNING *`,
            [price !== undefined ? Number(price) : null, tier || null, status || null, id]
        );
        if (upd.rows.length === 0) {
            return res.status(400).json({ success: false, message: 'ไม่พบรายการ หรือเลขนี้ถูกขายไปแล้ว' });
        }
        return res.json({ success: true, item: upd.rows[0], message: 'อัปเดตข้อมูลเลขสวยเรียบร้อยแล้ว' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// [WALLET-PREMIUM-NUMBERS] ฝั่งลูกค้า: ดูคลังเลขสวย + ซื้อเปลี่ยนเลขด้วยยอดเงินในกระเป๋า
// =========================================================================

// 1. ดึงรายการเลขสวยที่เปิดขาย (AVAILABLE เท่านั้น)
app.get('/api/wallet/premium-numbers', async (req, res) => {
    const tier = String(req.query.tier || 'ALL').trim();
    const q = String(req.query.q || '').trim();
    try {
        const where = [`status = 'AVAILABLE'`];
        const params = [];
        if (tier && tier !== 'ALL') {
            params.push(tier);
            where.push(`tier = $${params.length}`);
        }
        if (q) {
            params.push(`%${q}%`);
            where.push(`public_code ILIKE $${params.length}`);
        }
        const result = await pgPool.query(
            `SELECT id, public_code, tier, price
             FROM premium_account_numbers
             WHERE ${where.join(' AND ')}
             ORDER BY price DESC, id DESC
             LIMIT 100`,
            params
        );
        return res.json({ success: true, numbers: result.rows });
    } catch (err) {
        console.error('[WALLET-PREMIUM] list error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 2. ซื้อเลขสวยและเปลี่ยน public_code ทันที (หักเงินในกระเป๋า + ยืนยัน PIN 6 หลัก)
app.post('/api/wallet/premium-numbers/purchase', async (req, res) => {
    const { account_id, wallet_id, number_id, pin } = req.body || {};

    if (!account_id || !wallet_id || !number_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }
    if (!/^\d{6}$/.test(String(pin || ''))) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกรหัส PIN การเงิน 6 หลัก' });
    }

    // ตรวจสอบรหัส PIN 6 หลักด้วยฟังก์ชันมาตรฐานของระบบ
    try {
        const pinCheck = await verifyUserPin(pgPool, account_id, String(pin));
        if (!pinCheck.ok) {
            return res.status(400).json({ success: false, message: pinCheck.message || 'รหัส PIN การเงิน 6 หลักไม่ถูกต้อง' });
        }
    } catch (pinErr) {
        return res.status(500).json({ success: false, message: `ตรวจสอบ PIN ไม่สำเร็จ: ${pinErr.message}` });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1) ล็อกแถวเลขสวยที่ต้องการซื้อ
        const numRes = await client.query(
            `SELECT * FROM premium_account_numbers WHERE id = $1 FOR UPDATE`,
            [Number(number_id)]
        );
        if (numRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'ไม่พบเลขสวยรายการนี้' });
        }
        const premiumItem = numRes.rows[0];
        if (premiumItem.status !== 'AVAILABLE') {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'เสียใจด้วย เลขนี้ถูกซื้อไปแล้วหรือปิดการขายแล้ว' });
        }

        // 2) ล็อกแถวกระเป๋าเงินของลูกค้า
        const walletRes = await client.query(
            `SELECT * FROM wallets WHERE wallet_id = $1 AND account_id = $2 FOR UPDATE`,
            [wallet_id, account_id]
        );
        if (walletRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, message: 'ไม่พบกระเป๋าเงินหรือคุณไม่ใช่เจ้าของกระเป๋า' });
        }
        const wallet = walletRes.rows[0];
        const price = Number(premiumItem.price) || 0;
        const currentBalance = Number(wallet.balance) || 0;
        const lockedBalance = Number(wallet.locked_balance) || 0;
        const availableBalance = currentBalance - lockedBalance;

        if (availableBalance < price) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                message: `ยอดเงินที่ใช้ได้ไม่เพียงพอ (ต้องการ ฿${price.toLocaleString('th-TH')} แต่ใช้ได้ ฿${availableBalance.toLocaleString('th-TH')})`
            });
        }

        const oldCode = wallet.public_code;
        const newCode = premiumItem.public_code;
        const newBalance = currentBalance - price;

        // 3) หักเงินและเปลี่ยน public_code เป็นเลขใหม่ (ไม่กระทบ wallet_id และประวัติเดิม)
        await client.query(
            `UPDATE wallets
             SET balance = $1, public_code = $2, updated_at = NOW()
             WHERE wallet_id = $3`,
            [newBalance, newCode, wallet.wallet_id]
        );

        // 4) ปิดสถานะเลขสวยเป็น SOLD
        await client.query(
            `UPDATE premium_account_numbers
             SET status = 'SOLD', sold_to_account_id = $1, sold_at = NOW(), updated_at = NOW()
             WHERE id = $2`,
            [account_id, premiumItem.id]
        );

        // 5) บันทึกประวัติรายการเงินออกลง wallet_transactions ตามโครงสร้างคอลัมน์จริง
        const txId = crypto.randomUUID();
        const txRef = `PRM-${Date.now().toString().slice(-8)}`;
        await client.query(
            `INSERT INTO wallet_transactions (
                tx_id, wallet_id, tx_type, direction, amount,
                balance_before, balance_after, reference_type, reference_id,
                description, created_by, created_at, tx_ref, account_id,
                counterparty_name, note, status
             )
             VALUES (
                $1, $2, 'PREMIUM_NUMBER', 'OUT', $3,
                $4, $5, 'PREMIUM_NUMBER', $6,
                $7, $8, NOW(), $9, $10,
                $11, $12, 'COMPLETED'
             )`,
            [
                txId,
                wallet.wallet_id,
                price,
                currentBalance,
                newBalance,
                String(premiumItem.id),
                `ซื้อเลขสวย ${newCode}`,
                account_id,
                txRef,
                String(account_id),
                'ระบบคลังเลขสวย Banrao',
                `เปลี่ยนรหัสบัญชีจาก ${oldCode} เป็น ${newCode}`
            ]
        );

        await client.query('COMMIT');
        return res.json({
            success: true,
            old_code: oldCode,
            new_code: newCode,
            new_balance: newBalance,
            tx_ref: txRef,
            message: `เปลี่ยนรหัสบัญชีเป็น ${newCode} เรียบร้อยแล้ว!`
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[WALLET-PREMIUM] purchase error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});



// ============================================================================
// [SHOP-PHASE-1] ระบบคำขอเปิดร้านค้า + โปรไฟล์เจ้าของร้าน + อนุมัติฝั่งแอดมิน
// ============================================================================

// 1. ดึงรายการประเภทร้านค้ากลาง (ไม่ฝังโค้ด)
app.get('/api/shop-types', async (req, res) => {
    try {
        const result = await pgPool.query(
            `SELECT shop_type_id, code, name_th, name_en, icon, sort_order
             FROM master_shop_types
             WHERE is_active = TRUE
             ORDER BY sort_order ASC, shop_type_id ASC`
        );
        return res.json({ success: true, items: result.rows });
    } catch (err) {
        console.error('[SHOP] GET /api/shop-types error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});
// 1. ดึงข้อมูลเจ้าของร้าน + รูป Profile + ที่อยู่เต็ม (บ้านเลขที่ หมู่ บ้าน ตำบล อำเภอ จังหวัด)
app.get('/api/shops/applicant-profile', async (req, res) => {
    const account_id = String(req.query.account_id || '').trim();
    if (!account_id) return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });

    try {
        const result = await pgPool.query(
            `SELECT
                ua.account_id,
                ua.username_phone AS phone,
                ua.village_id,
                up.profile_id,
                up.first_name,
                up.last_name,
                up.nickname,
                up.house_no,
                up.citizen_id,
                v.village_no,
                v.village_name,
                st.tambon_name_th,
                st.zip_code,
                sa.amphure_name_th,
                sp.province_name_th,
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
                    ORDER BY cpm.uploaded_at DESC
                    LIMIT 1
                ) AS profile_image_url
             FROM user_accounts ua
             LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
             LEFT JOIN villages v ON ua.village_id = v.village_id
             LEFT JOIN sys_tambons st ON v.tambon_id = st.tambon_id
             LEFT JOIN sys_amphures sa ON st.amphure_id = sa.amphure_id
             LEFT JOIN sys_provinces sp ON sa.province_id = sp.province_id
             WHERE ua.account_id = $1
             LIMIT 1`,
            [account_id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลผู้ใช้' });
        }

        const p = result.rows[0];
        const parts = [
            p.house_no ? `บ้านเลขที่ ${p.house_no}` : '',
            p.village_no ? `หมู่ ${p.village_no}` : '',
            p.village_name ? `บ้าน${p.village_name}` : '',
            p.tambon_name_th ? `ต.${p.tambon_name_th}` : '',
            p.amphure_name_th ? `อ.${p.amphure_name_th}` : '',
            p.province_name_th ? `จ.${p.province_name_th}` : '',
            p.zip_code || ''
        ].filter(Boolean);

        return res.json({
            success: true,
            profile: {
                ...p,
                full_address: parts.join(' ')
            }
        });
    } catch (err) {
        console.error('[SHOP] GET /api/shops/applicant-profile error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 3. เช็กสถานะร้านค้าทั้งหมดของ User (ใช้ตัดสินใจซ่อนปุ่มขอเปิดร้าน + เปิดเมนู Sidebar ร้านค้า)
app.get('/api/shops/my', async (req, res) => {
    const account_id = String(req.query.account_id || '').trim();
    if (!account_id) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    }
    try {
        const result = await pgPool.query(
            `SELECT s.*, t.code AS shop_type_code, t.name_th AS shop_type_name
             FROM shops s
             LEFT JOIN master_shop_types t ON s.shop_type_id = t.shop_type_id
             WHERE s.owner_account_id = $1
             ORDER BY s.created_at DESC`,
            [account_id]
        );
        const shops = result.rows;
        const hasApprovedShop = shops.some((s) => s.status === 'APPROVED');
        const hasPendingShop = shops.some((s) => s.status === 'PENDING');

        return res.json({
            success: true,
            shops,
            has_approved_shop: hasApprovedShop,
            has_pending_shop: hasPendingShop,
            total_shops: shops.length
        });
    } catch (err) {
        console.error('[SHOP] GET /api/shops/my error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// 2. ยื่นคำขอเปิดร้านค้า (รองรับ มีที่นั่งกิน/บริการส่ง + รูปแกลเลอรีหลายรูปลง shop_galleries)
app.post('/api/shops/apply', async (req, res) => {
    const {
        owner_account_id, wallet_id, shop_type_id, shop_name, description,
        logo_url, cover_image_url, operating_hours,
        use_registered_address = true, registered_address, new_address,
        lat, lng, phone, tax_id, branch_name, vat_registered,
        has_dine_in = false, has_delivery = false, gallery_urls = []
    } = req.body || {};

    if (!owner_account_id || !shop_type_id || !String(shop_name || '').trim()) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกชื่อร้านและเลือกประเภทร้านค้า' });
    }
    if (lat === undefined || lat === null || lat === '' || lng === undefined || lng === null || lng === '') {
        return res.status(400).json({ success: false, message: 'กรุณากดดึงพิกัด GPS ณ ที่ตั้งร้านค้าของคุณก่อนส่งคำขอ' });
    }

    const finalAddress = use_registered_address
        ? String(registered_address || '').trim()
        : String(new_address || '').trim();

    if (!use_registered_address && !finalAddress) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกที่อยู่ร้านค้าใหม่' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        let targetWalletId = wallet_id || null;
        if (!targetWalletId) {
            const wRes = await client.query(
                `SELECT wallet_id FROM wallets WHERE account_id = $1 ORDER BY created_at ASC LIMIT 1`,
                [owner_account_id]
            );
            if (wRes.rows.length > 0) targetWalletId = wRes.rows[0].wallet_id;
        }

        const insertRes = await client.query(
            `INSERT INTO shops (
                owner_account_id, wallet_id, shop_type_id, shop_name, description,
                logo_url, cover_image_url, operating_hours, address, use_registered_address,
                lat, lng, phone, tax_id, branch_name, vat_registered,
                has_dine_in, has_delivery, status
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'APPROVED')
             RETURNING *`,
            [
                owner_account_id, targetWalletId, Number(shop_type_id), String(shop_name).trim(),
                description ? String(description).trim() : null,
                logo_url || null, cover_image_url || null,
                operating_hours ? JSON.stringify(operating_hours) : null,
                finalAddress || null, Boolean(use_registered_address),
                Number(lat), Number(lng),
                phone ? String(phone).trim() : null,
                tax_id ? String(tax_id).trim() : null,
                branch_name ? String(branch_name).trim() : 'สำนักงานใหญ่',
                Boolean(vat_registered), Boolean(has_dine_in), Boolean(has_delivery)
            ]
        );

        const newShop = insertRes.rows[0];

        if (!use_registered_address) {
            await client.query(
                `INSERT INTO shop_addresses (shop_id, address_line, lat, lng, is_primary)
                 VALUES ($1, $2, $3, $4, TRUE)`,
                [newShop.shop_id, finalAddress, Number(lat), Number(lng)]
            );
        }

        if (Array.isArray(gallery_urls) && gallery_urls.length > 0) {
            for (let i = 0; i < gallery_urls.length; i++) {
                const url = String(gallery_urls[i] || '').trim();
                if (url) {
                    await client.query(
                        `INSERT INTO shop_galleries (shop_id, image_url, sort_order) VALUES ($1, $2, $3)`,
                        [newShop.shop_id, url, i]
                    );
                }
            }
        }

        await client.query('COMMIT');
        return res.json({
            success: true,
            shop: newShop,
            message: 'ส่งคำขอเปิดร้านค้าเรียบร้อยแล้ว กรุณารอแอดมินตรวจสอบและอนุมัติ'
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[SHOP] POST /api/shops/apply error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 5. [ADMIN] ดึงรายการคำขอเปิดร้าน / ร้านค้าทั้งหมด พร้อมข้อมูลโปรไฟล์เจ้าของร้าน
app.get('/api/admin/shops', async (req, res) => {
    const status = String(req.query.status || 'ALL').toUpperCase();
    try {
        const params = [];
        let whereSql = '';
        if (status !== 'ALL') {
            params.push(status);
            whereSql = `WHERE s.status = $1`;
        }
        const result = await pgPool.query(
            `SELECT
                s.*,
                t.name_th AS shop_type_name,
                w.public_code AS wallet_public_code,
                ua.username_phone AS owner_phone,
                up.first_name AS owner_first_name,
                up.last_name AS owner_last_name,
                (
                    SELECT cpm.image_url
                    FROM citizen_profiles_media cpm
                    WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
                    ORDER BY cpm.uploaded_at DESC
                    LIMIT 1
                ) AS owner_profile_image
             FROM shops s
             LEFT JOIN master_shop_types t ON s.shop_type_id = t.shop_type_id
             LEFT JOIN wallets w ON s.wallet_id = w.wallet_id
             LEFT JOIN user_accounts ua ON s.owner_account_id = ua.account_id
             LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
             ${whereSql}
             ORDER BY
                CASE WHEN s.status = 'PENDING' THEN 0 ELSE 1 END,
                s.created_at DESC`,
            params
        );
        return res.json({ success: true, items: result.rows });
    } catch (err) {
        console.error('[ADMIN-SHOP] GET /api/admin/shops error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 6. [ADMIN] อนุมัติ / ปฏิเสธ / ระงับร้านค้า
app.patch('/api/admin/shops/:shop_id/review', async (req, res) => {
    const { shop_id } = req.params;
    const { action, reject_reason, admin_id } = req.body || {};
    const validActions = {
        APPROVE: 'APPROVED',
        REJECT: 'REJECTED',
        SUSPEND: 'SUSPENDED',
        CLOSE: 'CLOSED'
    };
    const nextStatus = validActions[String(action || '').toUpperCase()];
    if (!nextStatus) {
        return res.status(400).json({ success: false, message: 'ระบุ action ไม่ถูกต้อง (APPROVE / REJECT / SUSPEND / CLOSE)' });
    }

    try {
        const result = await pgPool.query(
            `UPDATE shops
             SET status = $1,
                 reject_reason = $2,
                 approved_at = CASE WHEN $1 = 'APPROVED' THEN NOW() ELSE approved_at END,
                 approved_by = CASE WHEN $1 = 'APPROVED' THEN COALESCE($3::uuid, approved_by) ELSE approved_by END,
                 updated_at = NOW()
             WHERE shop_id = $4
             RETURNING *`,
            [nextStatus, reject_reason || null, admin_id || null, shop_id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบร้านค้านี้ในระบบ' });
        }
        return res.json({
            success: true,
            shop: result.rows[0],
            message: `อัปเดตสถานะร้านค้าเป็น ${nextStatus} เรียบร้อยแล้ว`
        });
    } catch (err) {
        console.error('[ADMIN-SHOP] PATCH /api/admin/shops/:shop_id/review error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// ============================================================================
// [SHOP-SMART] บันทึกคำค้นหา + ดึงโฆษณาเด้งแทรก + ดึงโปรไฟล์ความสนใจผู้ซื้อ
// ============================================================================

// 1. บันทึกทุกคำค้นหา (ใช้ดันสินค้าในวันนี้ และเก็บพฤติกรรมระยะยาว)
app.post('/api/shop/track-search', async (req, res) => {
    const { account_id, keyword, shop_type_id } = req.body || {};
    if (!account_id || !String(keyword || '').trim()) {
        return res.json({ success: true });
    }
    try {
        await pgPool.query(
            `INSERT INTO user_search_logs (account_id, keyword, shop_type_id, searched_date)
             VALUES ($1, $2, $3, CURRENT_DATE)`,
            [account_id, String(keyword).trim().slice(0, 150), shop_type_id ? Number(shop_type_id) : null]
        );
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 2. ดึงโฆษณาเด้งแทรก & ข่าวส่วนลด ที่แอดมินเปิดใช้งาน (กรองตามเพศ/อายุผู้ดูอัตโนมัติ)
app.get('/api/shop/ads/active', async (req, res) => {
    const account_id = String(req.query.account_id || '').trim();
    try {
        let userGender = 'ALL';
        let userAge = null;

        if (account_id) {
            const uRes = await pgPool.query(
                `SELECT up.gender, EXTRACT(YEAR FROM AGE(CURRENT_DATE, up.dob))::int AS age
                 FROM user_accounts ua
                 LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
                 WHERE ua.account_id = $1 LIMIT 1`,
                [account_id]
            );
            if (uRes.rows[0]) {
                userGender = uRes.rows[0].gender || 'ALL';
                userAge = uRes.rows[0].age;
            }
        }

        const adsRes = await pgPool.query(
            `SELECT * FROM shop_ads
             WHERE is_active = TRUE
               AND starts_at <= NOW()
               AND (expires_at IS NULL OR expires_at > NOW())
               AND (target_gender = 'ALL' OR target_gender = $1)
               AND (target_min_age IS NULL OR $2::int IS NULL OR $2::int >= target_min_age)
               AND (target_max_age IS NULL OR $2::int IS NULL OR $2::int <= target_max_age)
             ORDER BY is_paid DESC, RANDOM()
             LIMIT 10`,
            [userGender, userAge]
        );

        return res.json({
            success: true,
            hero_banners: adsRes.rows.filter((a) => a.ad_type === 'HERO_BANNER'),
            popup_ad: adsRes.rows.find((a) => a.ad_type === 'POPUP') || null,
            inline_ads: adsRes.rows.filter((a) => a.ad_type === 'INLINE_CARD')
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 3. ดึงบริบทผู้ซื้อวันนี้ (คำค้นหาล่าสุด "เฉพาะวันนี้" + ข้อมูล เพศ/อายุ/อาชีพ)
app.get('/api/shop/user-context', async (req, res) => {
    const account_id = String(req.query.account_id || '').trim();
    if (!account_id) return res.json({ success: true, today_keywords: [], profile: null });
    try {
        const [profRes, kwRes] = await Promise.all([
            pgPool.query(
                `SELECT ua.occupation_id, up.gender, EXTRACT(YEAR FROM AGE(CURRENT_DATE, up.dob))::int AS age
                 FROM user_accounts ua
                 LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
                 WHERE ua.account_id = $1 LIMIT 1`,
                [account_id]
            ),
            pgPool.query(
                `SELECT DISTINCT keyword
                 FROM user_search_logs
                 WHERE account_id = $1 AND searched_date = CURRENT_DATE
                 ORDER BY keyword
                 LIMIT 5`,
                [account_id]
            )
        ]);
        return res.json({
            success: true,
            profile: profRes.rows[0] || null,
            today_keywords: kwRes.rows.map((r) => r.keyword)
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});


// 4. ดึงร้านค้าที่อนุมัติแล้ว (รองรับทั้งโหมด "ใกล้ฉัน", โหมด "ทั้งหมด/แผนที่ภาพรวม", และแสดงร้านของเจ้าของเสมอ)
app.get('/api/shops/nearby', async (req, res) => {
    const rawLat = req.query.lat;
    const rawLng = req.query.lng;
    const lat = Number(rawLat);
    const lng = Number(rawLng);
    const hasCoords =
        rawLat !== undefined && rawLat !== '' &&
        rawLng !== undefined && rawLng !== '' &&
        Number.isFinite(lat) && Number.isFinite(lng);

    const rawRadius = String(req.query.radius_km ?? '').trim().toUpperCase();
    const showAll =
        String(req.query.show_all || '').toLowerCase() === 'true' ||
        rawRadius === 'ALL' ||
        rawRadius === '0' ||
        !hasCoords;

    const radiusKm = Number.isFinite(Number(rawRadius)) && Number(rawRadius) > 0
        ? Number(rawRadius)
        : 5;

    const shopTypeId = req.query.shop_type_id && req.query.shop_type_id !== 'ALL'
        ? Number(req.query.shop_type_id)
        : null;

    const viewerAccountId = req.query.account_id ? String(req.query.account_id) : null;

    try {
        const params = [];

        let distanceExpr = `NULL::double precision AS distance_km`;
        if (hasCoords) {
            params.push(lat);
            const latIdx = params.length;
            params.push(lng);
            const lngIdx = params.length;
            distanceExpr = `(
                6371 * acos(
                    LEAST(1, GREATEST(-1,
                        cos(radians($${latIdx})) * cos(radians(s.lat)) *
                        cos(radians(s.lng) - radians($${lngIdx})) +
                        sin(radians($${latIdx})) * sin(radians(s.lat))
                    ))
                )
            ) AS distance_km`;
        }

        let typeFilter = '';
        if (shopTypeId) {
            params.push(shopTypeId);
            typeFilter = `AND s.shop_type_id = $${params.length}`;
        }

        let whereOuter = '';
        if (!showAll && hasCoords) {
            params.push(radiusKm);
            const radIdx = params.length;
            if (viewerAccountId) {
                params.push(viewerAccountId);
                const viewerIdx = params.length;
                whereOuter = `WHERE (sub.distance_km <= $${radIdx} OR sub.owner_account_id::text = $${viewerIdx}::text)`;
            } else {
                whereOuter = `WHERE sub.distance_km <= $${radIdx}`;
            }
        }

        const result = await pgPool.query(
            `SELECT * FROM (
                SELECT
                    s.shop_id, s.owner_account_id, s.shop_name, s.description, s.cover_image_url, s.logo_url,
                    s.address, s.lat, s.lng, s.phone, s.operating_hours,
                    s.has_dine_in, s.has_delivery, s.is_paid_boost, s.shop_type_id,
                    t.name_th AS shop_type_name,
                    TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS owner_name,
                    (
                        SELECT cpm.image_url
                        FROM citizen_profiles_media cpm
                        WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
                        ORDER BY cpm.uploaded_at DESC
                        LIMIT 1
                    ) AS owner_profile_image_url,
                    (
                        SELECT COUNT(*)::int
                        FROM shop_menu_items m
                        WHERE m.shop_id = s.shop_id AND m.is_available = TRUE
                    ) AS product_count,
                    (
                        SELECT COALESCE(json_agg(g.image_url ORDER BY g.sort_order ASC, g.created_at ASC), '[]'::json)
                        FROM shop_galleries g
                        WHERE g.shop_id = s.shop_id
                    ) AS gallery_urls,
                    ${distanceExpr}
                FROM shops s
                LEFT JOIN master_shop_types t ON s.shop_type_id = t.shop_type_id
                LEFT JOIN user_accounts ua ON s.owner_account_id = ua.account_id
                LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
                WHERE s.status = 'APPROVED'
                  AND s.lat IS NOT NULL
                  AND s.lng IS NOT NULL
                  ${typeFilter}
            ) sub
            ${whereOuter}
            ORDER BY sub.is_paid_boost DESC, sub.distance_km ASC NULLS LAST, sub.shop_id DESC
            LIMIT 200`,
            params
        );

        return res.json({
            success: true,
            show_all: showAll,
            radius_km: showAll ? 'ALL' : radiusKm,
            items: result.rows.map((r) => ({
                ...r,
                distance_km: r.distance_km !== null ? Number(Number(r.distance_km).toFixed(2)) : null
            }))
        });
    } catch (err) {
        console.error('[SHOP] GET /api/shops/nearby error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});



// ==========================================
// 1. ร้านค้าใกล้ฉัน (พร้อมรูป Profile เจ้าของ, ดาวเฉลี่ย, ยอด Like/Follow, ค่า GP/กม.)
// ==========================================
app.get('/api/shops/nearby', async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const radiusKm = Number(req.query.radius_km || 5);
    const shopTypeId = req.query.shop_type_id && req.query.shop_type_id !== 'ALL'
        ? Number(req.query.shop_type_id)
        : null;

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุพิกัด lat และ lng' });
    }

    try {
        const gpRes = await pgPool.query(
            `SELECT baht_per_km, min_fee FROM sys_delivery_gp_rates WHERE is_active = TRUE ORDER BY rate_id DESC LIMIT 1`
        );
        const gpPerKm = Number(gpRes.rows[0]?.baht_per_km ?? 10);
        const minGpFee = Number(gpRes.rows[0]?.min_fee ?? 10);

        const params = [lat, lng, radiusKm];
        let typeFilter = '';
        if (shopTypeId) {
            params.push(shopTypeId);
            typeFilter = `AND s.shop_type_id = $4`;
        }

        const result = await pgPool.query(
            `SELECT * FROM (
                SELECT
                    s.shop_id, s.owner_account_id, s.shop_name, s.description,
                    s.cover_image_url, s.logo_url, s.address, s.lat, s.lng, s.phone,
                    s.operating_hours, s.has_dine_in, s.has_delivery, s.is_paid_boost,
                    s.shop_type_id, t.name_th AS shop_type_name,
                    TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS owner_name,
                    (
                        SELECT cpm.image_url FROM citizen_profiles_media cpm
                        WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
                        ORDER BY cpm.uploaded_at DESC LIMIT 1
                    ) AS owner_profile_image_url,
                    (SELECT COUNT(*)::int FROM shop_interactions si WHERE si.shop_id = s.shop_id AND si.interaction_type = 'LIKE') AS like_count,
                    (SELECT COUNT(*)::int FROM shop_interactions si WHERE si.shop_id = s.shop_id AND si.interaction_type = 'FOLLOW') AS follower_count,
                    (SELECT COUNT(*)::int FROM shop_reviews sr WHERE sr.shop_id = s.shop_id) AS review_count,
                    COALESCE((SELECT ROUND(AVG(sr.rating_overall), 1) FROM shop_reviews sr WHERE sr.shop_id = s.shop_id), 0) AS avg_rating,
                    (
                        SELECT COALESCE(json_agg(g.image_url ORDER BY g.sort_order ASC, g.created_at ASC), '[]'::json)
                        FROM shop_galleries g WHERE g.shop_id = s.shop_id
                    ) AS gallery_urls,
                    (
                        6371 * acos(LEAST(1, GREATEST(-1,
                            cos(radians($1)) * cos(radians(s.lat)) *
                            cos(radians(s.lng) - radians($2)) +
                            sin(radians($1)) * sin(radians(s.lat))
                        )))
                    ) AS distance_km
                FROM shops s
                LEFT JOIN master_shop_types t ON s.shop_type_id = t.shop_type_id
                LEFT JOIN user_accounts ua ON s.owner_account_id = ua.account_id
                LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
                WHERE s.status = 'APPROVED' AND s.lat IS NOT NULL AND s.lng IS NOT NULL
                  ${typeFilter}
            ) sub
            WHERE sub.distance_km <= $3
            ORDER BY sub.is_paid_boost DESC, sub.distance_km ASC
            LIMIT 50`,
            params
        );

        return res.json({
            success: true,
            radius_km: radiusKm,
            gp_per_km: gpPerKm,
            min_gp_fee: minGpFee,
            items: result.rows.map((r) => {
                const dist = Number(Number(r.distance_km).toFixed(2));
                const deliveryFee = Math.max(minGpFee, Math.ceil(dist) * gpPerKm);
                return { ...r, distance_km: dist, delivery_fee: deliveryFee, gp_per_km: gpPerKm };
            })
        });
    } catch (err) {
        console.error('[SHOP] GET /api/shops/nearby error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 2. รายละเอียดร้านแบบเต็ม (ดาว 4 ด้าน, รีวิว, เมนู, โพสต์กิจกรรม+คอมเม้นต์)
// ==========================================
app.get('/api/shops/:shop_id/detail', async (req, res) => {
    const { shop_id } = req.params;
    const account_id = String(req.query.account_id || '').trim();

    try {
        const [statsRes, userIntRes, reviewsRes, menuRes, postsRes] = await Promise.all([
            pgPool.query(
                `SELECT
                    COUNT(*)::int AS review_count,
                    COALESCE(ROUND(AVG(rating_cleanliness), 1), 0) AS avg_cleanliness,
                    COALESCE(ROUND(AVG(rating_service), 1), 0) AS avg_service,
                    COALESCE(ROUND(AVG(rating_taste), 1), 0) AS avg_taste,
                    COALESCE(ROUND(AVG(rating_overall), 1), 0) AS avg_overall,
                    (SELECT COUNT(*)::int FROM shop_interactions WHERE shop_id = $1 AND interaction_type = 'LIKE') AS like_count,
                    (SELECT COUNT(*)::int FROM shop_interactions WHERE shop_id = $1 AND interaction_type = 'FOLLOW') AS follower_count
                 FROM shop_reviews WHERE shop_id = $1`,
                [shop_id]
            ),
            account_id
                ? pgPool.query(
                    `SELECT interaction_type FROM shop_interactions WHERE shop_id = $1 AND account_id = $2`,
                    [shop_id, account_id]
                )
                : Promise.resolve({ rows: [] }),
            pgPool.query(
                `SELECT sr.*,
                    TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS reviewer_name,
                    (SELECT cpm.image_url FROM citizen_profiles_media cpm WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE ORDER BY cpm.uploaded_at DESC LIMIT 1) AS reviewer_avatar
                 FROM shop_reviews sr
                 LEFT JOIN user_accounts ua ON sr.account_id = ua.account_id
                 LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
                 WHERE sr.shop_id = $1
                 ORDER BY sr.created_at DESC LIMIT 30`,
                [shop_id]
            ),
            pgPool.query(
                `SELECT * FROM shop_menu_items WHERE shop_id = $1 AND is_available = TRUE ORDER BY created_at DESC`,
                [shop_id]
            ),
            pgPool.query(
                `SELECT sp.*,
                    (
                        SELECT COALESCE(json_agg(json_build_object(
                            'comment_id', c.comment_id,
                            'comment_text', c.comment_text,
                            'created_at', c.created_at,
                            'author_name', TRIM(CONCAT(COALESCE(up2.first_name, ''), ' ', COALESCE(up2.last_name, '')))
                        ) ORDER BY c.created_at ASC), '[]'::json)
                        FROM shop_post_comments c
                        LEFT JOIN user_accounts ua2 ON c.account_id = ua2.account_id
                        LEFT JOIN user_profiles up2 ON ua2.profile_id = up2.profile_id
                        WHERE c.post_id = sp.post_id
                    ) AS comments
                 FROM shop_posts sp
                 WHERE sp.shop_id = $1
                 ORDER BY sp.created_at DESC LIMIT 20`,
                [shop_id]
            )
        ]);

        const types = userIntRes.rows.map((r) => r.interaction_type);
        return res.json({
            success: true,
            stats: statsRes.rows[0],
            liked: types.includes('LIKE'),
            followed: types.includes('FOLLOW'),
            reviews: reviewsRes.rows,
            menu_items: menuRes.rows,
            posts: postsRes.rows
        });
    } catch (err) {
        console.error('[SHOP] GET detail error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 3. กด Like / ติดตามร้าน (Toggle)
// ==========================================
app.post('/api/shops/:shop_id/toggle-interaction', async (req, res) => {
    const { shop_id } = req.params;
    const { account_id, type } = req.body || {};
    if (!account_id || !['LIKE', 'FOLLOW'].includes(type)) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }
    try {
        const exists = await pgPool.query(
            `SELECT interaction_id FROM shop_interactions WHERE shop_id = $1 AND account_id = $2 AND interaction_type = $3`,
            [shop_id, account_id, type]
        );
        let active = false;
        if (exists.rows.length > 0) {
            await pgPool.query(`DELETE FROM shop_interactions WHERE interaction_id = $1`, [exists.rows[0].interaction_id]);
        } else {
            await pgPool.query(
                `INSERT INTO shop_interactions (shop_id, account_id, interaction_type) VALUES ($1, $2, $3)`,
                [shop_id, account_id, type]
            );
            active = true;
        }
        const countRes = await pgPool.query(
            `SELECT COUNT(*)::int AS cnt FROM shop_interactions WHERE shop_id = $1 AND interaction_type = $2`,
            [shop_id, type]
        );
        return res.json({ success: true, active, count: countRes.rows[0].cnt });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 4. ส่งรีวิวและคะแนนดาว 3 ด้าน
// ==========================================
app.post('/api/shops/:shop_id/reviews', async (req, res) => {
    const { shop_id } = req.params;
    const { account_id, rating_cleanliness, rating_service, rating_taste, comment } = req.body || {};
    if (!account_id) return res.status(400).json({ success: false, message: 'กรุณาเข้าสู่ระบบก่อนรีวิว' });
    try {
        const ins = await pgPool.query(
            `INSERT INTO shop_reviews (shop_id, account_id, rating_cleanliness, rating_service, rating_taste, comment)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [shop_id, account_id, Number(rating_cleanliness || 5), Number(rating_service || 5), Number(rating_taste || 5), String(comment || '').trim()]
        );
        return res.json({ success: true, review: ins.rows[0] });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 5. โพสต์รูปกิจกรรมร้านค้า & คอมเม้นต์ใต้โพสต์
// ==========================================
app.post('/api/shops/:shop_id/posts', async (req, res) => {
    const { shop_id } = req.params;
    const { author_account_id, title, caption, image_url } = req.body || {};
    if (!author_account_id || !title || !image_url) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อภาพและรูปกิจกรรม' });
    }
    try {
        const ins = await pgPool.query(
            `INSERT INTO shop_posts (shop_id, author_account_id, title, caption, image_url)
             VALUES ($1, $2, $3, $4, $5) RETURNING *`,
            [shop_id, author_account_id, String(title).trim(), String(caption || '').trim(), image_url]
        );
        return res.json({ success: true, post: ins.rows[0] });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/shops/posts/:post_id/comments', async (req, res) => {
    const { post_id } = req.params;
    const { account_id, comment_text } = req.body || {};
    if (!account_id || !String(comment_text || '').trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาพิมพ์ข้อความคอมเม้นต์' });
    }
    try {
        const ins = await pgPool.query(
            `INSERT INTO shop_post_comments (post_id, account_id, comment_text) VALUES ($1, $2, $3) RETURNING *`,
            [post_id, account_id, String(comment_text).trim()]
        );
        return res.json({ success: true, comment: ins.rows[0] });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});



// ============================================================================
// 1. GET /api/admin/shops/requests?status=PENDING|APPROVED|REJECTED|ALL
// ดึงรายการคำขอเปิดร้านค้า + ข้อมูลผู้สมัคร + สถานะ Free / VIP + รูปแกลเลอรี
// ============================================================================
app.get("/api/admin/shops/requests", async (req, res) => {
  try {
    const status = (req.query.status || "PENDING").toUpperCase();
    const params = [];
    let whereClause = "";

    if (status !== "ALL") {
      params.push(status);
      whereClause = `WHERE s.status = $1`;
    }

    const sql = `
      SELECT
        s.shop_id,
        s.owner_account_id,
        s.shop_type_id,
        COALESCE(mt.name_th, 'ร้านค้าชุมชน') AS shop_type_name,
        s.shop_name,
        s.description,
        s.cover_image_url,
        s.address,
        s.lat,
        s.lng,
        s.phone AS shop_phone,
        s.tax_id,
        s.branch_name,
        s.vat_registered,
        s.operating_hours,
        s.use_registered_address,
        s.has_dine_in,
        s.has_delivery,
        s.status,
        s.reject_reason,
        s.approved_at,
        s.approved_by,
        s.created_at,
        -- ข้อมูลผู้ยื่นคำขอ + สถานะ Free / VIP
        ua.username_phone AS owner_phone,
        COALESCE(ua.tier_code, 'FREE') AS tier_code,
        CASE
          WHEN UPPER(COALESCE(ua.tier_code, '')) LIKE '%VIP%' THEN 'VIP'
          ELSE 'Free'
        END AS member_tier_label,
        TRIM(COALESCE(up.first_name, '') || ' ' || COALESCE(up.last_name, '')) AS owner_full_name,
        up.nickname AS owner_nickname,
        -- ข้อมูลแอดมินผู้อนุมัติ (ถ้ามี)
        TRIM(COALESCE(emp.first_name, '') || ' ' || COALESCE(emp.last_name, '')) AS approved_by_name,
        -- รูปแกลเลอรีของร้าน
        COALESCE(
          (
            SELECT json_agg(g.image_url ORDER BY g.sort_order ASC, g.created_at ASC)
            FROM shop_galleries g
            WHERE g.shop_id = s.shop_id
          ),
          '[]'::json
        ) AS gallery_urls
      FROM shops s
      LEFT JOIN master_shop_types mt ON mt.shop_type_id = s.shop_type_id
      LEFT JOIN user_accounts ua ON ua.account_id = s.owner_account_id
      LEFT JOIN user_profiles up ON up.profile_id = ua.profile_id
      LEFT JOIN hr_employees emp ON emp.account_id = s.approved_by
      ${whereClause}
      ORDER BY
        CASE WHEN s.status = 'PENDING' THEN 0 ELSE 1 END,
        s.created_at DESC
    `;

    const result = await pool.query(sql, params);
    res.json({ success: true, items: result.rows });
  } catch (err) {
    console.error("GET /api/admin/shops/requests error:", err);
    res.status(500).json({ success: false, message: "โหลดรายการคำขอเปิดร้านไม่สำเร็จ" });
  }
});

// ============================================================================
// 2. POST /api/admin/shops/:shop_id/review
// อนุมัติ (APPROVE) หรือ ไม่อนุมัติ (REJECT) พร้อมบังคับตรวจสอบ PIN ของแอดมิน
// ============================================================================
app.post("/api/admin/shops/:shop_id/review", async (req, res) => {
  try {
    const { shop_id } = req.params;
    const { action, reject_reason, pin, admin_account_id } = req.body;

    if (!admin_account_id) {
      return res.status(401).json({ success: false, message: "ไม่พบรหัสบัญชีแอดมิน" });
    }
    if (!pin || String(pin).trim().length < 4) {
      return res.status(400).json({ success: false, message: "กรุณากรอกรหัส PIN เพื่อยืนยัน" });
    }
    if (!["APPROVE", "REJECT"].includes(action)) {
      return res.status(400).json({ success: false, message: "คำสั่งไม่ถูกต้อง (ต้องเป็น APPROVE หรือ REJECT)" });
    }
    if (action === "REJECT" && !String(reject_reason || "").trim()) {
      return res.status(400).json({ success: false, message: "กรุณาระบุเหตุผลที่ไม่อนุมัติ" });
    }

    // TODO: ตรวจสอบ PIN ของ admin_account_id (จะเสียบ Query ตาราง PIN จริงให้ทันทีหลังได้ผล SQL)
    const isPinValid = await verifyAdminPin(pool, admin_account_id, pin);
    if (!isPinValid) {
      return res.status(403).json({ success: false, message: "รหัส PIN ไม่ถูกต้อง" });
    }

    const newStatus = action === "APPROVE" ? "APPROVED" : "REJECTED";
    const reason = action === "REJECT" ? String(reject_reason).trim() : null;

    const updateRes = await pool.query(
      `
      UPDATE shops
      SET status = $1,
          reject_reason = $2,
          approved_by = $3,
          approved_at = NOW(),
          updated_at = NOW()
      WHERE shop_id = $4
      RETURNING shop_id, shop_name, status, approved_by, approved_at, reject_reason
      `,
      [newStatus, reason, admin_account_id, shop_id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "ไม่พบร้านค้านี้ในระบบ" });
    }

    res.json({
      success: true,
      message: action === "APPROVE" ? "อนุมัติเปิดร้านค้าเรียบร้อยแล้ว" : "ปฏิเสธคำขอเปิดร้านค้าเรียบร้อยแล้ว",
      shop: updateRes.rows[0],
    });
  } catch (err) {
    console.error("POST /api/admin/shops/:shop_id/review error:", err);
    res.status(500).json({ success: false, message: "เกิดข้อผิดพลาดในการบันทึกผลการตรวจสอบ" });
  }
});

// ============================================================================
// 🏪 API หลังบ้านเจ้าของร้านค้า (Merchant Dashboard)
// ============================================================================

// 1. ดึงข้อมูลร้านค้าที่อนุมัติแล้วของเจ้าของร้าน + รายการสินค้าทั้งหมด
app.get('/api/merchant/my-shop', async (req, res) => {
    const accountId = req.query.account_id;
    if (!accountId) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    }
    try {
        const shopRes = await pgPool.query(
            `SELECT s.*, t.name_th AS shop_type_name
             FROM shops s
             LEFT JOIN master_shop_types t ON s.shop_type_id = t.shop_type_id
             WHERE s.owner_account_id = $1 AND s.status = 'APPROVED'
             ORDER BY s.created_at DESC
             LIMIT 1`,
            [accountId]
        );

        if (shopRes.rowCount === 0) {
            return res.json({ success: true, shop: null, products: [] });
        }

        const shop = shopRes.rows[0];
        const prodRes = await pgPool.query(
            `SELECT *
             FROM shop_menu_items
             WHERE shop_id = $1
             ORDER BY is_available DESC, item_id DESC`,
            [shop.shop_id]
        );

        return res.json({
            success: true,
            shop,
            products: prodRes.rows
        });
    } catch (err) {
        console.error('[MERCHANT] GET /api/merchant/my-shop error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});
// 2. แก้ไขข้อมูลร้านค้าของตัวเอง (ครบทุกฟิลด์ตามหน้าลงทะเบียน)
app.put('/api/merchant/my-shop/:shop_id', async (req, res) => {
    const { shop_id } = req.params;
    const {
        owner_account_id,
        shop_name,
        description,
        phone,
        address,
        cover_image_url,
        operating_hours,
        has_dine_in,
        has_delivery,
        vat_registered,
        tax_id,
        branch_name
    } = req.body;

    try {
        const updateRes = await pgPool.query(
            `UPDATE shops
             SET shop_name = COALESCE($1, shop_name),
                 description = COALESCE($2, description),
                 phone = COALESCE($3, phone),
                 address = COALESCE($4, address),
                 cover_image_url = COALESCE($5, cover_image_url),
                 operating_hours = COALESCE($6::jsonb, operating_hours),
                 has_dine_in = COALESCE($7, has_dine_in),
                 has_delivery = COALESCE($8, has_delivery),
                 vat_registered = COALESCE($9, vat_registered),
                 tax_id = COALESCE($10, tax_id),
                 branch_name = COALESCE($11, branch_name),
                 updated_at = NOW()
             WHERE shop_id = $12 AND owner_account_id = $13
             RETURNING *`,
            [
                shop_name,
                description,
                phone,
                address,
                cover_image_url,
                operating_hours ? JSON.stringify(operating_hours) : null,
                has_dine_in,
                has_delivery,
                vat_registered,
                tax_id,
                branch_name,
                shop_id,
                owner_account_id
            ]
        );

        if (updateRes.rowCount === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบร้านค้าหรือไม่มีสิทธิ์แก้ไข' });
        }

        return res.json({ success: true, shop: updateRes.rows[0] });
    } catch (err) {
        console.error('[MERCHANT] PUT /api/merchant/my-shop error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});
// 3. เพิ่มสินค้า / เมนูใหม่ (รองรับหมวดหมู่, น้ำหนักกล่อง, ต้นทุน, ค่าการตลาด, โปรโมชั่น+เวลานับถอยหลัง)
app.post('/api/merchant/shops/:shop_id/products', async (req, res) => {
    const { shop_id } = req.params;
    const {
        owner_account_id,
        item_name,
        description,
        price,
        image_url,
        image_title,
        image_description,
        allow_dine_in = true,
        allow_pickup = true,
        allow_delivery = true,
        category_id = null,
        weight_grams = 0,
        cost_price = 0,
        marketing_fee = 0,
        marketing_fee_type = 'BAHT',
        promo_type = 'NONE',
        promo_min_spend = 0,
        promo_start_at = null,
        promo_end_at = null
    } = req.body;

    if (!item_name || price === undefined || price === '') {
        return res.status(400).json({ success: false, message: 'กรุณาระบุชื่อสินค้าและราคา' });
    }

    try {
        // ตรวจสอบว่าเป็นเจ้าของร้านจริง
        const ownerCheck = await pgPool.query(
            `SELECT shop_id FROM shops WHERE shop_id = $1 AND owner_account_id = $2`,
            [shop_id, owner_account_id]
        );
        if (ownerCheck.rowCount === 0) {
            return res.status(403).json({ success: false, message: 'คุณไม่มีสิทธิ์เพิ่มสินค้าในร้านนี้' });
        }

        const insRes = await pgPool.query(
            `INSERT INTO shop_menu_items (
                shop_id, item_name, description, price, image_url,
                image_title, image_description,
                allow_dine_in, allow_pickup, allow_delivery,
                category_id, weight_grams, cost_price,
                marketing_fee, marketing_fee_type,
                promo_type, promo_min_spend, promo_start_at, promo_end_at,
                is_available
            ) VALUES (
                $1, $2, $3, $4, $5,
                $6, $7,
                $8, $9, $10,
                $11, $12, $13,
                $14, $15,
                $16, $17, $18, $19,
                TRUE
            )
            RETURNING *`,
            [
                shop_id,
                item_name.trim(),
                description || '',
                Number(price),
                image_url || null,
                image_title || '',
                image_description || '',
                Boolean(allow_dine_in),
                Boolean(allow_pickup),
                Boolean(allow_delivery),
                category_id ? Number(category_id) : null,
                Boolean(allow_delivery) ? Number(weight_grams || 0) : 0,
                Number(cost_price || 0),
                Number(marketing_fee || 0),
                marketing_fee_type || 'BAHT',
                promo_type || 'NONE',
                promo_type === 'MIN_SPEND' ? Number(promo_min_spend || 0) : 0,
                promo_type !== 'NONE' && promo_start_at ? promo_start_at : null,
                promo_type !== 'NONE' && promo_end_at ? promo_end_at : null
            ]
        );

        return res.json({ success: true, product: insRes.rows[0] });
    } catch (err) {
        console.error('[MERCHANT] POST products error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 4. แก้ไขสินค้า หรือ เปิด-ปิดการขายชั่วคราว (Soft Toggle ไม่ลบข้อมูล)
app.put('/api/merchant/products/:item_id', async (req, res) => {
    const { item_id } = req.params;
    const {
        owner_account_id,
        item_name,
        description,
        price,
        image_url,
        image_title,
        image_description,
        allow_dine_in,
        allow_pickup,
        allow_delivery,
        is_available,
        category_id,
        weight_grams,
        cost_price,
        marketing_fee,
        marketing_fee_type,
        promo_type,
        promo_min_spend,
        promo_start_at,
        promo_end_at
    } = req.body;

    try {
        const updRes = await pgPool.query(
            `UPDATE shop_menu_items m
             SET item_name = COALESCE($1, m.item_name),
                 description = COALESCE($2, m.description),
                 price = COALESCE($3, m.price),
                 image_url = COALESCE($4, m.image_url),
                 image_title = COALESCE($5, m.image_title),
                 image_description = COALESCE($6, m.image_description),
                 allow_dine_in = COALESCE($7, m.allow_dine_in),
                 allow_pickup = COALESCE($8, m.allow_pickup),
                 allow_delivery = COALESCE($9, m.allow_delivery),
                 is_available = COALESCE($10, m.is_available),
                 category_id = COALESCE($11, m.category_id),
                 weight_grams = COALESCE($12, m.weight_grams),
                 cost_price = COALESCE($13, m.cost_price),
                 marketing_fee = COALESCE($14, m.marketing_fee),
                 marketing_fee_type = COALESCE($15, m.marketing_fee_type),
                 promo_type = COALESCE($16, m.promo_type),
                 promo_min_spend = COALESCE($17, m.promo_min_spend),
                 promo_start_at = CASE WHEN $16::varchar = 'NONE' THEN NULL ELSE COALESCE($18, m.promo_start_at) END,
                 promo_end_at = CASE WHEN $16::varchar = 'NONE' THEN NULL ELSE COALESCE($19, m.promo_end_at) END,
                 updated_at = NOW()
             FROM shops s
             WHERE m.shop_id = s.shop_id
               AND m.item_id = $20
               AND s.owner_account_id = $21
             RETURNING m.*`,
            [
                item_name ?? null,
                description ?? null,
                price !== undefined && price !== '' ? Number(price) : null,
                image_url ?? null,
                image_title ?? null,
                image_description ?? null,
                allow_dine_in ?? null,
                allow_pickup ?? null,
                allow_delivery ?? null,
                is_available ?? null,
                category_id !== undefined && category_id !== '' ? Number(category_id) : null,
                weight_grams !== undefined && weight_grams !== '' ? Number(weight_grams) : null,
                cost_price !== undefined && cost_price !== '' ? Number(cost_price) : null,
                marketing_fee !== undefined && marketing_fee !== '' ? Number(marketing_fee) : null,
                marketing_fee_type ?? null,
                promo_type ?? null,
                promo_min_spend !== undefined && promo_min_spend !== '' ? Number(promo_min_spend) : null,
                promo_start_at ?? null,
                promo_end_at ?? null,
                item_id,
                owner_account_id
            ]
        );

        if (updRes.rowCount === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบสินค้าหรือไม่มีสิทธิ์แก้ไข' });
        }

        return res.json({ success: true, product: updRes.rows[0] });
    } catch (err) {
        console.error('[MERCHANT] PUT products error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// ดึงรายการสินค้าที่เปิดขายของร้านค้า (สำหรับหน้าร้านฝั่งลูกค้า + โปรโมชั่น + ค่าคอมรีวิว)
app.get('/api/shops/:shop_id/products', async (req, res) => {
    const { shop_id } = req.params;
    try {
        const result = await pgPool.query(
            `SELECT item_id, shop_id, item_name, description, price,
                    image_url, image_title, image_description,
                    allow_dine_in, allow_pickup, allow_delivery, is_available,
                    category_id, weight_grams,
                    marketing_fee, marketing_fee_type,
                    promo_type, promo_min_spend, promo_start_at, promo_end_at
             FROM shop_menu_items
             WHERE shop_id = $1 AND is_available = TRUE
             ORDER BY item_id DESC`,
            [shop_id]
        );
        return res.json({ success: true, items: result.rows });
    } catch (err) {
        console.error('[SHOP] GET /api/shops/:shop_id/products error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// ============================================================================
// 🛒 API ระบบสั่งซื้อ + พักเงินกลาง Wallet Escrow (Checkout)
// ============================================================================
// 1. ดึงค่าบริการกลาง (GP / ค่าส่ง / ค่าบริการระบบ) + ข้อมูลผู้ซื้อจริง (พร้อมรูปโปรไฟล์) + ยอดเงิน Wallet ปัจจุบัน
app.get('/api/shops/checkout-context', async (req, res) => {
    const accountId = req.query.account_id;
    try {
        const feeRes = await pgPool.query(
            `SELECT * FROM sys_shop_fee_settings ORDER BY setting_id ASC LIMIT 1`
        );
        const feeSettings = feeRes.rows[0] || {
            gp_percent: 10,
            system_fee_percent: 2,
            buyer_service_fee: 0,
            delivery_base_fee: 10,
            delivery_per_km_fee: 10,
            rider_fee_percent: 10,
            sla_accept_minutes: 5,
            sla_prep_minutes: 15,
            sla_pack_minutes: 5
        };

        let buyer = null;
        if (accountId) {
            const buyerRes = await pgPool.query(
                `SELECT
                    ua.account_id,
                    ua.username_phone,
                    TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS full_name,
                    (
                        SELECT cpm.image_url
                        FROM citizen_profiles_media cpm
                        WHERE cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
                        ORDER BY cpm.uploaded_at DESC
                        LIMIT 1
                    ) AS avatar_url,
                    (
                        SELECT w.balance
                        FROM wallets w
                        WHERE w.account_id = ua.account_id AND (w.status IS NULL OR w.status = 'ACTIVE')
                        ORDER BY CASE WHEN w.owner_type IN ('PERSONAL', 'USER', 'CITIZEN') THEN 0 ELSE 1 END, w.created_at ASC
                        LIMIT 1
                    ) AS wallet_balance,
                    (
                        SELECT w.locked_balance
                        FROM wallets w
                        WHERE w.account_id = ua.account_id AND (w.status IS NULL OR w.status = 'ACTIVE')
                        ORDER BY CASE WHEN w.owner_type IN ('PERSONAL', 'USER', 'CITIZEN') THEN 0 ELSE 1 END, w.created_at ASC
                        LIMIT 1
                    ) AS locked_balance
                 FROM user_accounts ua
                 LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
                 WHERE ua.account_id = $1
                 LIMIT 1`,
                [accountId]
            );
            if (buyerRes.rowCount > 0) {
                buyer = {
                    account_id: buyerRes.rows[0].account_id,
                    full_name: buyerRes.rows[0].full_name || buyerRes.rows[0].username_phone,
                    phone: buyerRes.rows[0].username_phone || '',
                    avatar_url: buyerRes.rows[0].avatar_url || null,
                    wallet_balance: Number(buyerRes.rows[0].wallet_balance || 0),
                    locked_balance: Number(buyerRes.rows[0].locked_balance || 0)
                };
            }
        }

        return res.json({ success: true, fee_settings: feeSettings, buyer });
    } catch (err) {
        console.error('[SHOP] GET /api/shops/checkout-context error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});
// =========================================================================
// [SHOP-ESCROW-HELPER] ประเมินความเป็นไปได้จัดส่ง (กาแฟเย็น/อาหารร้อน/ไรเดอร์) + สร้างใบอธิบายยอดหักเงิน
// =========================================================================
function calcShopDistanceKm(lat1, lng1, lat2, lng2) {
    const a1 = Number(lat1), o1 = Number(lng1), a2 = Number(lat2), o2 = Number(lng2);
    if ([a1, o1, a2, o2].some((v) => !Number.isFinite(v) || v === 0)) return null;
    const R = 6371;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(a2 - a1);
    const dLng = toRad(o2 - o1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a1)) * Math.cos(toRad(a2)) * Math.sin(dLng / 2) ** 2;
    return Number((2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(2));
}

async function analyzeShopOrderFeasibility(client, {
    shop,
    verifiedItems = [],
    fulfillmentType = 'DELIVERY',
    distanceKm = null,
    estimatedTravelMinutes = 0,
    deliveryFee = 0,
    shipCfg = {},
    prepMinutes = 15,
    packMinutes = 5
}) {
    if (fulfillmentType !== 'DELIVERY') {
        return {
            level: 'FEASIBLE',
            can_deliver: true,
            headline: fulfillmentType === 'DINE_IN' ? 'ทานที่ร้าน — สะดวกพร้อมให้บริการ' : 'มารับเองที่ร้าน — ไม่มีค่าจัดส่ง',
            reasons: [],
            suggestion: ''
        };
    }

    const combinedText = [
        ...verifiedItems.map((i) => `${i.item_name || ''} ${i.description || ''}`),
        shop.shop_type_name || '',
        shop.shop_name || ''
    ].join(' ').toLowerCase();

    let sensitivity = {
        group: 'DRY_GENERAL',
        label: 'สินค้าทั่วไป / ของชำ / ของใช้',
        safe_km: 15,
        max_km: Number(shipCfg.freight_radius_km || 30),
        advice: 'สินค้าทนต่อการขนส่ง สามารถจัดส่งตามระยะทางได้ปกติค่ะ'
    };

    if (/(กาแฟ|คาเฟ่|เอสเปรสโซ|อเมริกาโน|ลาเต้|คาปูชิโน|มัทฉะ|ชาเย็น|ชาเขียว|ชาไทย|ชานม|ไข่มุก|โกโก้|นมเย็น|น้ำปั่น|สมูทตี้|ไอศกรีม|ไอติม|บิงซู|น้ำแข็งไส|coffee|cafe|ice)/i.test(combinedText)) {
        sensitivity = {
            group: 'COLD_MELTING',
            label: 'เครื่องดื่มเย็น / กาแฟ / ของละลายง่าย',
            safe_km: 3.5,
            max_km: Math.min(8, Number(shipCfg.food_radius_km || 10)),
            advice: 'แนะนำพิมพ์หมายเหตุแจ้งร้าน "แยกน้ำแข็ง/แยกช็อต" เพื่อไม่ให้น้ำแข็งละลายจนเสียรสชาติค่ะ'
        };
    } else if (/(ก๋วยเตี๋ยว|บะหมี่|ราเมง|เย็นตาโฟ|สุกี้|ต้มยำ|ต้มแซ่บ|แกง|สเต็ก|ของทอด|ไก่ทอด|เฟรนช์ฟราย|หมูกระทะ|ชาบู)/i.test(combinedText)) {
        sensitivity = {
            group: 'HOT_SOUP_CRISPY',
            label: 'อาหารร้อน / เมนูเส้น / ของทอด',
            safe_km: 5,
            max_km: Math.min(12, Number(shipCfg.food_radius_km || 12)),
            advice: 'แนะนำแจ้งร้านแยกน้ำซุปหรือแยกซอส เพื่อให้เส้นไม่อืดและยังคงความอร่อยค่ะ'
        };
    } else if (/(อาหาร|ข้าว|ส้มตำ|ยำ|กะเพรา|ผัด|กับข้าว|ผลไม้|ผักสด|เนื้อสด)/i.test(combinedText)) {
        sensitivity = {
            group: 'FRESH_FOOD',
            label: 'อาหารสด / อาหารปรุงสุก',
            safe_km: 6,
            max_km: Number(shipCfg.food_radius_km || 15),
            advice: 'จัดส่งได้ตามปกติ ระยะเวลาขึ้นอยู่กับคิวร้านและระยะทางค่ะ'
        };
    }

    // เช็กจำนวนไรเดอร์ออนไลน์จริงในพื้นที่
    let nearbyOnlineRiders = 0;
    try {
        const maxRad = Number(shipCfg.default_radius_km || 15);
        const rRes = await client.query(`
            SELECT COALESCE(live_lat, current_lat) AS lat, COALESCE(live_lng, current_lng) AS lng
            FROM shipper_profiles
            WHERE COALESCE(is_online, FALSE) = TRUE
              AND COALESCE(UPPER(approval_status), 'APPROVED') = 'APPROVED'
        `);
        nearbyOnlineRiders = (rRes.rows || []).filter((r) => {
            const d = calcShopDistanceKm(shop.lat, shop.lng, r.lat, r.lng);
            return d === null || d <= maxRad;
        }).length;
    } catch {}

    const totalEstMin = Number(prepMinutes) + Number(packMinutes) + Number(estimatedTravelMinutes || 10);
    const reasons = [];
    let level = 'FEASIBLE';
    let canDeliver = true;
    let suggestion = sensitivity.advice;

    if (shop.has_delivery === false) {
        return {
            level: 'NOT_RECOMMENDED',
            can_deliver: false,
            sensitivity_group: sensitivity.group,
            sensitivity_label: sensitivity.label,
            distance_km: distanceKm,
            estimated_total_minutes: totalEstMin,
            nearby_riders: nearbyOnlineRiders,
            headline: 'ร้านนี้ยังไม่เปิดบริการจัดส่ง',
            reasons: ['ร้านรองรับเฉพาะการมารับเองหรือทานที่ร้านค่ะ'],
            suggestion: 'กรุณาเปลี่ยนรูปแบบเป็น "มารับเอง" หรือ "กินที่ร้าน" แทนนะคะ'
        };
    }

    const nonDeliverable = verifiedItems.filter((i) => i.allow_delivery === false);
    if (nonDeliverable.length > 0) {
        level = 'NOT_RECOMMENDED';
        canDeliver = false;
        reasons.push(`สินค้า "${nonDeliverable.map((x) => x.item_name).join(', ')}" ไม่รองรับบริการจัดส่ง`);
    }

    if (distanceKm !== null) {
        if (distanceKm > sensitivity.max_km) {
            level = 'NOT_RECOMMENDED';
            reasons.push(`ระยะทาง ${distanceKm} กม. ไกลเกินระยะที่เหมาะสมสำหรับ${sensitivity.label} (แนะนำไม่เกิน ${sensitivity.max_km} กม.)`);
            if (sensitivity.group === 'COLD_MELTING') {
                reasons.push(`ใช้เวลารวมประมาณ ${totalEstMin} นาที น้ำแข็งจะละลายเกือบหมดและเสียรสชาติ`);
                suggestion = 'ไม่แนะนำให้สั่งจัดส่งระยะนี้ค่ะ แนะนำเลือกร้านกาแฟที่ใกล้กว่า หรือเปลี่ยนเป็นแวะมารับเองนะคะ';
            } else {
                reasons.push(`ค่าจัดส่งสูง (฿${deliveryFee}) และใช้เวลาประมาณ ${totalEstMin} นาที`);
                suggestion = 'ระยะทางค่อนข้างไกล แนะนำมารับเองหรือเลือกร้านใกล้เคียงแทนค่ะ';
            }
        } else if (distanceKm > sensitivity.safe_km || (sensitivity.group === 'COLD_MELTING' && totalEstMin > 25)) {
            if (level === 'FEASIBLE') level = 'RISKY_WITH_ADVICE';
            reasons.push(`ระยะทาง ${distanceKm} กม. (ถึงใน ~${totalEstMin} นาที) ส่งได้แต่มีความเสี่ยงสำหรับ${sensitivity.label}`);
            if (sensitivity.group === 'COLD_MELTING') {
                reasons.push('น้ำแข็งอาจเริ่มละลายระหว่างทาง ทำให้รสชาติจืดลงได้');
            }
        } else {
            reasons.push(`ระยะทาง ${distanceKm} กม. ใกล้และเหมาะสมมากสำหรับ${sensitivity.label} (ถึงใน ~${totalEstMin} นาที)`);
        }
    } else {
        if (level === 'FEASIBLE') level = 'RISKY_WITH_ADVICE';
        reasons.push('ยังไม่มีพิกัดจุดส่งที่ชัดเจน กรุณากดปุ่ม "พิกัดปัจจุบัน (GPS)" หรือปักหมุดให้ตรงจุดส่ง');
    }

    if (nearbyOnlineRiders === 0) {
        if (level === 'FEASIBLE') level = 'RISKY_WITH_ADVICE';
        reasons.push('ขณะนี้ยังไม่พบไรเดอร์ออนไลน์ในระยะใกล้ (อาจต้องรอรับงานนานกว่าปกติ)');
    } else {
        reasons.push(`มีไรเดอร์ออนไลน์พร้อมรับงานในพื้นที่ ${nearbyOnlineRiders} คน`);
    }

    const headlineMap = {
        FEASIBLE: 'จัดส่งได้สะดวก เหมาะสมมาก',
        RISKY_WITH_ADVICE: 'จัดส่งได้ แต่มีข้อควรระวังเรื่องคุณภาพสินค้า',
        NOT_RECOMMENDED: 'ไม่แนะนำให้จัดส่งในระยะนี้'
    };

    return {
        level,
        can_deliver: canDeliver,
        sensitivity_group: sensitivity.group,
        sensitivity_label: sensitivity.label,
        distance_km: distanceKm,
        estimated_total_minutes: totalEstMin,
        nearby_riders: nearbyOnlineRiders,
        headline: headlineMap[level],
        reasons,
        suggestion
    };
}

function buildEscrowDeductionLines({
    itemCount = 0,
    subtotalAmount = 0,
    deliveryFee = 0,
    buyerServiceFee = 0,
    tipAmount = 0,
    fulfillmentType = 'DELIVERY',
    distanceKm = 0,
    firstKmFee = 25,
    perKmFee = 10
}) {
    const isDelivery = fulfillmentType === 'DELIVERY';
    const lines = [
        {
            key: 'SUBTOTAL',
            label: `ค่าสินค้า/อาหาร (${itemCount} ชิ้น)`,
            amount: subtotalAmount,
            why: 'พักเงินไว้ในระบบกลาง Banrao Escrow และจะโอนให้ร้านค้าเมื่อคุณได้รับสินค้าครบถ้วนถูกต้อง'
        }
    ];

    if (isDelivery) {
        lines.push({
            key: 'DELIVERY_FEE',
            label: `ค่าบริการจัดส่ง (${Number(distanceKm || 0).toFixed(2)} กม.)`,
            amount: deliveryFee,
            why: `คำนวณจากค่าเริ่มต้น 1 กม.แรก ฿${firstKmFee} + ระยะทางส่วนเกิน (ประมาณ กม.ละ ฿${Math.round(perKmFee)}) เพื่อเป็นค่าน้ำมันและค่าแรงพี่ไรเดอร์`
        });
    }

    if (buyerServiceFee > 0) {
        lines.push({
            key: 'BUYER_SERVICE_FEE',
            label: 'ค่าบริการดูแลระบบ (Escrow)',
            amount: buyerServiceFee,
            why: 'ใช้ดูแลระบบพักเงินกลางและคุ้มครองสิทธิ์ผู้ซื้อหากเกิดปัญหาสินค้าไม่ครบหรือยกเลิกออเดอร์'
        });
    }

    if (isDelivery) {
        lines.push({
            key: 'RIDER_TIP',
            label: 'ทิปกำลังใจไรเดอร์',
            amount: tipAmount,
            why: tipAmount > 0
                ? 'คุณเลือกให้เพิ่มเป็นกำลังใจคนขับ — ระบบส่งตรงให้พี่ไรเดอร์เต็ม 100% โดยไม่หัก GP หรือค่าธรรมเนียมใดๆ'
                : 'ไม่บังคับค่ะ (เลือกไม่ให้ทิป หรือให้เพิ่ม 10–50 บาทตามความพอใจได้)'
        });
    }

    return lines;
}

// 1.5 พรีวิวสรุปยอดหักเงิน Banrao Escrow + วิเคราะห์ความเป็นไปได้จัดส่ง + เหตุผลทุกบรรทัด (เรียกก่อนกดสั่งจริง)
app.post('/api/shops/orders/checkout-preview', async (req, res) => {
    const {
        shop_id,
        buyer_account_id = null,
        fulfillment_type = 'DELIVERY',
        delivery_lat,
        delivery_lng,
        tip_amount = 0,
        rider_tip_amount = 0,
        items = []
    } = req.body || {};

    if (!shop_id || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ success: false, message: 'ข้อมูลสินค้าไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        const shopRes = await client.query(`
            SELECT s.shop_id, s.shop_name, s.lat, s.lng, s.status, s.has_delivery, s.has_dine_in,
                   COALESCE(mst.name_th, 'ร้านค้าชุมชน') AS shop_type_name
            FROM shops s
            LEFT JOIN master_shop_types mst ON mst.shop_type_id = s.shop_type_id
            WHERE s.shop_id = $1 LIMIT 1
        `, [shop_id]);
        if (shopRes.rowCount === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบร้านค้า' });
        }
        const shop = shopRes.rows[0];

        const itemIds = items.map((i) => i.item_id).filter(Boolean);
        const menuRes = await client.query(
            `SELECT item_id, item_name, description, price, is_available, allow_delivery
             FROM shop_menu_items WHERE shop_id = $1 AND item_id = ANY($2::uuid[])`,
            [shop_id, itemIds]
        );
        const menuMap = new Map(menuRes.rows.map((m) => [m.item_id, m]));

        let subtotalAmount = 0;
        let totalItemCount = 0;
        const verifiedItems = [];
        for (const reqItem of items) {
            const dbItem = menuMap.get(reqItem.item_id);
            if (!dbItem) continue;
            const qty = Math.max(1, parseInt(reqItem.quantity, 10) || 1);
            const lineTotal = Number((Number(dbItem.price) * qty).toFixed(2));
            subtotalAmount += lineTotal;
            totalItemCount += qty;
            verifiedItems.push({ ...dbItem, quantity: qty, total_price: lineTotal });
        }
        subtotalAmount = Number(subtotalAmount.toFixed(2));

        const feeRes = await client.query(`SELECT * FROM sys_shop_fee_settings ORDER BY setting_id ASC LIMIT 1`);
        const fee = feeRes.rows[0] || {
            buyer_service_fee: 0, delivery_base_fee: 25, delivery_per_km_fee: 10,
            sla_prep_minutes: 15, sla_pack_minutes: 5
        };

        const shipperCfgRes = await client.query(
            `SELECT * FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`
        );
        const shipCfg = shipperCfgRes.rows[0] || {};

        let distanceKm = null;
        let deliveryFee = 0;
        let estimatedTravelMinutes = 0;
        const firstKmFee = Number(shipCfg.first_km_base_fee ?? shipCfg.base_fee_first_km ?? fee.delivery_base_fee ?? 25);
        const perMeterFee = Number(shipCfg.price_per_meter ?? shipCfg.per_meter_fee ?? 0);
        const perKmFee = perMeterFee > 0 ? perMeterFee * 1000 : Number(fee.delivery_per_km_fee ?? 10);

        if (fulfillment_type === 'DELIVERY') {
            distanceKm = calcShopDistanceKm(shop.lat, shop.lng, delivery_lat, delivery_lng);
            const calcDist = distanceKm ?? 0;
            const extraMeters = Math.max(0, Math.round(calcDist * 1000) - 1000);
            const extraKm = Math.max(0, Math.ceil(calcDist) - 1);
            const rawDeliveryFee = perMeterFee > 0 ? firstKmFee + extraMeters * perMeterFee : firstKmFee + extraKm * perKmFee;
            deliveryFee = Number(Math.max(firstKmFee, rawDeliveryFee).toFixed(2));
            estimatedTravelMinutes = Math.max(5, Math.ceil((calcDist / 30) * 60) + 5);
        }

        const buyerServiceFee = Number(fee.buyer_service_fee || 0);
        const rawTip = Number(tip_amount || rider_tip_amount || 0);
        const tipAmount = fulfillment_type === 'DELIVERY' ? Number(Math.min(5000, Math.max(0, rawTip)).toFixed(2)) : 0;
        const totalAmount = Number((subtotalAmount + deliveryFee + buyerServiceFee + tipAmount).toFixed(2));

        const queueRes = await client.query(
            `SELECT COALESCE(MAX(queue_number), 0)::int + 1 AS next_queue
             FROM shop_orders
             WHERE shop_id = $1
               AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date`,
            [shop_id]
        );
        const nextQueueNumber = queueRes.rows[0]?.next_queue || 1;

        const feasibility = await analyzeShopOrderFeasibility(client, {
            shop,
            verifiedItems,
            fulfillmentType: fulfillment_type,
            distanceKm,
            estimatedTravelMinutes,
            deliveryFee,
            shipCfg,
            prepMinutes: Number(fee.sla_prep_minutes || 15),
            packMinutes: Number(fee.sla_pack_minutes || 5)
        });

        const deductionLines = buildEscrowDeductionLines({
            itemCount: totalItemCount,
            subtotalAmount,
            deliveryFee,
            buyerServiceFee,
            tipAmount,
            fulfillmentType: fulfillment_type,
            distanceKm: distanceKm ?? 0,
            firstKmFee,
            perKmFee
        });

        let walletBalance = null;
        if (buyer_account_id) {
            const wRes = await client.query(
                `SELECT balance FROM wallets
                 WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
                 ORDER BY CASE WHEN owner_type IN ('PERSONAL', 'USER', 'CITIZEN') THEN 0 ELSE 1 END, created_at ASC
                 LIMIT 1`,
                [buyer_account_id]
            );
            if (wRes.rowCount > 0) walletBalance = Number(wRes.rows[0].balance || 0);
        }

        return res.json({
            success: true,
            data: {
                fulfillment_type,
                distance_km: distanceKm,
                estimated_travel_minutes: estimatedTravelMinutes,
                next_queue_number: nextQueueNumber,
                subtotal_amount: subtotalAmount,
                delivery_fee: deliveryFee,
                buyer_service_fee: buyerServiceFee,
                rider_tip_amount: tipAmount,
                total_amount: totalAmount,
                wallet_balance: walletBalance,
                is_balance_enough: walletBalance === null ? null : walletBalance >= totalAmount,
                feasibility,
                deduction_lines: deductionLines
            }
        });
    } catch (err) {
        console.error('[SHOP] POST /api/shops/orders/checkout-preview error:', err);
        return res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 2. สร้างคำสั่งซื้อ + หักเงินจาก Wallet พักไว้ที่ locked_balance (Escrow) + รวมทิปไรเดอร์ 100% + รันคิว + สร้าง QR Token
app.post('/api/shops/orders/checkout', async (req, res) => {
    const {
        shop_id,
        buyer_account_id,
        promoter_account_id = null,
        fulfillment_type = 'DELIVERY',
        delivery_address,
        delivery_lat,
        delivery_lng,
        buyer_note,
        tip_amount = 0,
        rider_tip_amount = 0,
        items = []
    } = req.body;

    if (!shop_id || !buyer_account_id || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ success: false, message: 'ข้อมูลคำสั่งซื้อไม่ครบถ้วน' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        // 1) ดึงข้อมูลร้านค้า
        const shopRes = await client.query(
            `SELECT s.shop_id, s.shop_name, s.lat, s.lng, s.status, s.has_delivery, s.has_dine_in,
                    COALESCE(mst.name_th, 'ร้านค้าชุมชน') AS shop_type_name
             FROM shops s
             LEFT JOIN master_shop_types mst ON mst.shop_type_id = s.shop_type_id
             WHERE s.shop_id = $1 LIMIT 1`,
            [shop_id]
        );
        if (shopRes.rowCount === 0 || shopRes.rows[0].status !== 'APPROVED') {
            throw new Error('ไม่พบร้านค้าหรือร้านค้ายังไม่เปิดให้บริการ');
        }
        const shop = shopRes.rows[0];

        // 2) ดึงข้อมูลผู้ซื้อจริง
        const buyerRes = await client.query(
            `SELECT ua.username_phone,
                    TRIM(CONCAT(COALESCE(up.first_name, ''), ' ', COALESCE(up.last_name, ''))) AS full_name
             FROM user_accounts ua
             LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
             WHERE ua.account_id = $1 LIMIT 1`,
            [buyer_account_id]
        );
        const buyerName = buyerRes.rows[0]?.full_name || buyerRes.rows[0]?.username_phone || 'ลูกค้า Banrao';
        const buyerPhone = buyerRes.rows[0]?.username_phone || '';

        // 3) ดึงราคาสินค้าจริง + ค่าการตลาดจากฐานข้อมูล
        const itemIds = items.map((i) => i.item_id);
        const menuRes = await client.query(
            `SELECT item_id, item_name, description, price, is_available, allow_delivery,
                    COALESCE(marketing_fee, 0) AS marketing_fee,
                    COALESCE(marketing_fee_type, 'BAHT') AS marketing_fee_type
             FROM shop_menu_items
             WHERE shop_id = $1 AND item_id = ANY($2::uuid[])`,
            [shop_id, itemIds]
        );
        const menuMap = new Map(menuRes.rows.map((m) => [m.item_id, m]));

        let subtotalAmount = 0;
        let affiliateFeeAmount = 0;
        let totalItemCount = 0;
        const verifiedItems = [];

        for (const reqItem of items) {
            const dbItem = menuMap.get(reqItem.item_id);
            const qty = Math.max(1, parseInt(reqItem.quantity, 10) || 1);
            if (!dbItem || !dbItem.is_available) {
                throw new Error(`สินค้า "${reqItem.item_name || ''}" ปิดการขายชั่วคราว`);
            }
            const unitPrice = Number(dbItem.price);
            const lineTotal = Number((unitPrice * qty).toFixed(2));
            subtotalAmount += lineTotal;
            totalItemCount += qty;

            const rawFee = Number(dbItem.marketing_fee || 0);
            let lineMarketingFee = 0;
            if (rawFee > 0) {
                lineMarketingFee =
                    dbItem.marketing_fee_type === 'PERCENT'
                        ? Number(((lineTotal * rawFee) / 100).toFixed(2))
                        : Number((rawFee * qty).toFixed(2));
                if (lineMarketingFee > lineTotal) lineMarketingFee = lineTotal;
            }
            affiliateFeeAmount += lineMarketingFee;

            verifiedItems.push({
                item_id: dbItem.item_id,
                item_name: dbItem.item_name,
                description: dbItem.description || '',
                allow_delivery: dbItem.allow_delivery !== false,
                unit_price: unitPrice,
                quantity: qty,
                total_price: lineTotal
            });
        }
        subtotalAmount = Number(subtotalAmount.toFixed(2));
        affiliateFeeAmount = Number(affiliateFeeAmount.toFixed(2));
        const gpBaseAmount = Number(Math.max(0, subtotalAmount - affiliateFeeAmount).toFixed(2));

        // 4) ดึงค่าบริการกลางและค่าจัดส่งจาก sys_shipper_settings
        const feeRes = await client.query(
            `SELECT * FROM sys_shop_fee_settings ORDER BY setting_id ASC LIMIT 1`
        );
        const fee = feeRes.rows[0] || {
            gp_percent: 10,
            system_fee_percent: 2,
            buyer_service_fee: 0,
            delivery_base_fee: 25,
            delivery_per_km_fee: 10,
            rider_fee_percent: 15,
            sla_accept_minutes: 5,
            sla_prep_minutes: 15,
            sla_pack_minutes: 5
        };

        const shipperCfgRes = await client.query(
            `SELECT * FROM sys_shipper_settings WHERE setting_key = 'GLOBAL_SHIPPER_CONFIG' LIMIT 1`
        );
        const shipCfg = shipperCfgRes.rows[0] || {};

        let distanceKm = null;
        let deliveryFee = 0;
        let estimatedTravelMinutes = 0;
        const firstKmFee = Number(
            shipCfg.first_km_base_fee ?? shipCfg.base_fee_first_km ?? fee.delivery_base_fee ?? 25
        );
        const perMeterFee = Number(shipCfg.price_per_meter ?? shipCfg.per_meter_fee ?? 0);
        const perKmFee = perMeterFee > 0 ? perMeterFee * 1000 : Number(fee.delivery_per_km_fee ?? 10);

        if (fulfillment_type === 'DELIVERY') {
            distanceKm = calcShopDistanceKm(shop.lat, shop.lng, delivery_lat, delivery_lng);
            const calcDist = distanceKm ?? 0;
            const extraMeters = Math.max(0, Math.round(calcDist * 1000) - 1000);
            const extraKm = Math.max(0, Math.ceil(calcDist) - 1);
            const rawDeliveryFee =
                perMeterFee > 0
                    ? firstKmFee + extraMeters * perMeterFee
                    : firstKmFee + extraKm * perKmFee;

            deliveryFee = Number(Math.max(firstKmFee, rawDeliveryFee).toFixed(2));
            estimatedTravelMinutes = Math.max(5, Math.ceil((calcDist / 30) * 60) + 5);
        }

        const buyerServiceFee = Number(fee.buyer_service_fee || 0);
        const rawTip = Number(tip_amount || rider_tip_amount || 0);
        const tipAmount = fulfillment_type === 'DELIVERY' ? Number(Math.min(5000, Math.max(0, rawTip)).toFixed(2)) : 0;

        // ยอดพักเงินรวมสุทธิ = ค่าสินค้า + ค่าส่ง + ค่าบริการระบบ + ทิปไรเดอร์
        const totalAmount = Number((subtotalAmount + deliveryFee + buyerServiceFee + tipAmount).toFixed(2));

        const gpPercent = Number(fee.gp_percent || 0);
        const systemFeePercent = Number(fee.system_fee_percent || 0);
        const gpAmount = Number(((gpBaseAmount * gpPercent) / 100).toFixed(2));
        const systemFeeAmount = Number(((gpBaseAmount * systemFeePercent) / 100).toFixed(2));
        const payableAffiliateFee = promoter_account_id ? affiliateFeeAmount : 0;
        const merchantNetAmount = Number(
            Math.max(0, subtotalAmount - payableAffiliateFee - gpAmount - systemFeeAmount).toFixed(2)
        );
        const riderFeePercent = Number(
            shipCfg.shipper_gp_percent ?? shipCfg.gp_percent ?? fee.rider_fee_percent ?? 15
        );
        // ทิปส่งตรงถึงพี่ไรเดอร์เต็ม 100% (ไม่หัก GP ไรเดอร์จากยอดทิป)
        const riderNetAmount = Number((deliveryFee * (1 - riderFeePercent / 100) + tipAmount).toFixed(2));

        const slaAcceptMin = Number(fee.sla_accept_minutes || 5);
        const slaPrepMin = Number(fee.sla_prep_minutes || 15);
        const slaPackMin = Number(fee.sla_pack_minutes || 5);

        const feasibility = await analyzeShopOrderFeasibility(client, {
            shop,
            verifiedItems,
            fulfillmentType: fulfillment_type,
            distanceKm,
            estimatedTravelMinutes,
            deliveryFee,
            shipCfg,
            prepMinutes: slaPrepMin,
            packMinutes: slaPackMin
        });

        const deductionLines = buildEscrowDeductionLines({
            itemCount: totalItemCount,
            subtotalAmount,
            deliveryFee,
            buyerServiceFee,
            tipAmount,
            fulfillmentType: fulfillment_type,
            distanceKm: distanceKm ?? 0,
            firstKmFee,
            perKmFee
        });

        // 5) ล็อกกระเป๋าเงินผู้ซื้อ (FOR UPDATE) + โยกเข้า locked_balance (Escrow)
        const walletRes = await client.query(
            `SELECT wallet_id, balance, COALESCE(locked_balance, 0) AS locked_balance, public_code
             FROM wallets
             WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
             ORDER BY CASE WHEN owner_type IN ('PERSONAL', 'USER', 'CITIZEN') THEN 0 ELSE 1 END, created_at ASC
             LIMIT 1
             FOR UPDATE`,
            [buyer_account_id]
        );

        if (walletRes.rowCount === 0) {
            throw new Error('ไม่พบกระเป๋าเงิน Banrao Wallet ของคุณ กรุณาเปิดกระเป๋าเงินก่อนสั่งซื้อ');
        }

        const wallet = walletRes.rows[0];
        const balanceBefore = Number(wallet.balance || 0);
        if (balanceBefore < totalAmount) {
            throw new Error(
                `ยอดเงินในกระเป๋าไม่เพียงพอ (คงเหลือ ฿${balanceBefore.toLocaleString()} / ต้องชำระ ฿${totalAmount.toLocaleString()})`
            );
        }

        const balanceAfter = Number((balanceBefore - totalAmount).toFixed(2));
        const newLockedBalance = Number((Number(wallet.locked_balance || 0) + totalAmount).toFixed(2));

        await client.query(
            `UPDATE wallets
             SET balance = $1, locked_balance = $2, updated_at = NOW()
             WHERE wallet_id = $3`,
            [balanceAfter, newLockedBalance, wallet.wallet_id]
        );

        // 6) รันเลขคิวประจำวัน + สร้างเลขที่ออเดอร์
        const queueRes = await client.query(
            `SELECT COALESCE(MAX(queue_number), 0)::int + 1 AS next_queue
             FROM shop_orders
             WHERE shop_id = $1
               AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date`,
            [shop_id]
        );
        const queueNumber = queueRes.rows[0].next_queue;
        const nowStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const rand4 = Math.floor(1000 + Math.random() * 9000);
        const orderNo = `BR-${nowStamp}-${rand4}`;
        const walletTxRef = `ESC-${nowStamp}-${rand4}`;

        // 7) บันทึกออเดอร์ลง shop_orders (พร้อม rider_tip_amount และ delivery_feasibility_json)
        const orderIns = await client.query(
            `INSERT INTO shop_orders (
                order_no, shop_id, buyer_account_id, fulfillment_type,
                delivery_address, delivery_lat, delivery_lng, buyer_note,
                buyer_name, buyer_phone, queue_number,
                pickup_qr_token, delivery_qr_token,
                subtotal_amount, delivery_fee, buyer_service_fee, rider_tip_amount, total_amount,
                gp_percent, gp_amount, system_fee_percent, system_fee_amount,
                merchant_net_amount, rider_net_amount,
                escrow_status, wallet_tx_ref, status,
                accept_deadline_at, prep_minutes, pack_minutes, estimated_travel_minutes,
                promoter_account_id, affiliate_fee_amount, gp_base_amount,
                delivery_feasibility_json
            ) VALUES (
                $1, $2, $3, $4,
                $5, $6, $7, $8,
                $9, $10, $11,
                replace(gen_random_uuid()::text, '-', ''), replace(gen_random_uuid()::text, '-', ''),
                $12, $13, $14, $15, $16,
                $17, $18, $19, $20,
                $21, $22,
                'HELD', $23, 'PENDING',
                NOW() + ($24 || ' minutes')::interval, $25, $26, $27,
                $28, $29, $30,
                $31
            ) RETURNING *`,
            [
                orderNo, shop_id, buyer_account_id, fulfillment_type,
                delivery_address || null, delivery_lat || null, delivery_lng || null, buyer_note || '',
                buyerName, buyerPhone, queueNumber,
                subtotalAmount, deliveryFee, buyerServiceFee, tipAmount, totalAmount,
                gpPercent, gpAmount, systemFeePercent, systemFeeAmount,
                merchantNetAmount, riderNetAmount,
                walletTxRef, String(slaAcceptMin), slaPrepMin, slaPackMin, estimatedTravelMinutes,
                promoter_account_id || null, payableAffiliateFee, gpBaseAmount,
                JSON.stringify(feasibility)
            ]
        );
        const order = orderIns.rows[0];

        // 8) บันทึกรายการสินค้าลง shop_order_items
        for (const vi of verifiedItems) {
            await client.query(
                `INSERT INTO shop_order_items (order_id, item_id, item_name, unit_price, quantity, total_price)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [order.order_id, vi.item_id, vi.item_name, vi.unit_price, vi.quantity, vi.total_price]
            );
        }

        // 9) บันทึกประวัติธุรกรรมกระเป๋าเงิน (ระบุทิปและยอดพักเงินชัดเจน)
        const tipNoteText = tipAmount > 0 ? ` (รวมทิปไรเดอร์ ฿${tipAmount})` : '';
        await client.query(
            `INSERT INTO wallet_transactions (
                wallet_id, account_id, tx_ref, tx_type, direction,
                amount, balance_before, balance_after,
                reference_type, reference_id, counterparty_name,
                description, note, status, created_by
            ) VALUES (
                $1, $2, $3, 'SHOP_ESCROW_HOLD', 'OUT',
                $4, $5, $6,
                'SHOP_ORDER', $7, $8,
                $9, $10, 'HELD', $11
            )`,
            [
                wallet.wallet_id,
                String(buyer_account_id),
                walletTxRef,
                totalAmount,
                balanceBefore,
                balanceAfter,
                String(order.order_id),
                shop.shop_name,
                `พักเงินกลางสั่งซื้อสินค้า #${orderNo} (${shop.shop_name})${tipNoteText}`,
                `ชำระค่าสินค้า ฿${subtotalAmount}${deliveryFee > 0 ? ` + ค่าส่ง ฿${deliveryFee}` : ''}${tipAmount > 0 ? ` + ทิปไรเดอร์ ฿${tipAmount}` : ''}${buyer_note ? ` • ${buyer_note}` : ''}`,
                buyer_account_id
            ]
        );

        // 9.5) บันทึกเงินพักกลางเข้ากระเป๋าเงินระบบ (SYS_ESCROW_POOL)
        await recordSystemWalletTx(client, {
            walletCode: 'SYS_ESCROW_POOL',
            direction: 'CREDIT',
            category: 'ESCROW_HOLD',
            amount: totalAmount,
            txRef: `SYS-ESC-IN-${orderNo}`,
            referenceType: 'SHOP_ORDER',
            referenceId: order.order_id,
            orderNo,
            counterpartyAccountId: buyer_account_id,
            counterpartyName: order.buyer_name,
            description: `รับเงินพักกลางออเดอร์ #${orderNo} ร้าน ${shop.shop_name}${tipNoteText}`,
            metadata: {
                shop_id: shop.shop_id,
                shop_name: shop.shop_name,
                subtotal_amount: subtotalAmount,
                delivery_fee: deliveryFee,
                buyer_service_fee: buyerServiceFee,
                rider_tip_amount: tipAmount
            },
            createdBy: buyer_account_id
        });

        // 10) บันทึกประวัติสถานะเริ่มต้น
        await client.query(
            `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
             VALUES ($1, NULL, 'PENDING', $2, 'BUYER', $3)`,
            [order.order_id, buyer_account_id, `ลูกค้าสั่งซื้อสินค้า คิวที่ #${queueNumber} พักเงิน ฿${totalAmount}${tipNoteText}`]
        );

        await client.query('COMMIT');

        return res.json({
            success: true,
            order,
            feasibility,
            deduction_lines: deductionLines,
            wallet_balance: balanceAfter,
            locked_balance: newLockedBalance
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[SHOP] POST /api/shops/orders/checkout error:', err);
        return res.status(400).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 3. ยกเลิกออเดอร์ฝั่งผู้ซื้อ (ได้เฉพาะตอนสถานะ PENDING) พร้อมคืนเงินอัตโนมัติ
app.post('/api/shops/orders/:order_id/cancel', async (req, res) => {
    const { order_id } = req.params;
    const { buyer_account_id, reason = 'ผู้ซื้อยกเลิกคำสั่งซื้อ' } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const ordRes = await client.query(
            `SELECT o.*, s.shop_name
             FROM shop_orders o
             JOIN shops s ON o.shop_id = s.shop_id
             WHERE o.order_id = $1 AND o.buyer_account_id = $2
             FOR UPDATE OF o`,
            [order_id, buyer_account_id]
        );
        if (ordRes.rowCount === 0) throw new Error('ไม่พบคำสั่งซื้อ');
        const order = ordRes.rows[0];
        if (order.status !== 'PENDING') {
            throw new Error('ไม่สามารถยกเลิกได้ เนื่องจากร้านค้ารับออเดอร์แล้ว');
        }

        // คืนเงินจาก locked_balance กลับเข้า balance
        const wRes = await client.query(
            `SELECT wallet_id, balance, COALESCE(locked_balance, 0) AS locked_balance
             FROM wallets
             WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
             ORDER BY CASE WHEN owner_type IN ('PERSONAL', 'USER', 'CITIZEN') THEN 0 ELSE 1 END, created_at ASC
             LIMIT 1 FOR UPDATE`,
            [buyer_account_id]
        );
        if (wRes.rowCount === 0) throw new Error('ไม่พบกระเป๋าเงินสำหรับคืนยอด');

        const wallet = wRes.rows[0];
        const refundAmount = Number(order.total_amount);
        const balBefore = Number(wallet.balance);
        const balAfter = Number((balBefore + refundAmount).toFixed(2));
        const newLocked = Math.max(0, Number((Number(wallet.locked_balance) - refundAmount).toFixed(2)));

        await client.query(
            `UPDATE wallets SET balance = $1, locked_balance = $2, updated_at = NOW() WHERE wallet_id = $3`,
            [balAfter, newLocked, wallet.wallet_id]
        );

        // ตัดเงินออกจากกองกลางระบบ (SYS_ESCROW_POOL) เพื่อคืนลูกค้า
        await recordSystemWalletTx(client, {
            walletCode: 'SYS_ESCROW_POOL',
            direction: 'DEBIT',
            category: 'ESCROW_REFUND',
            amount: refundAmount,
            txRef: `SYS-ESC-REF-${order.order_no}`,
            referenceType: 'SHOP_ORDER',
            referenceId: order.order_id,
            orderNo: order.order_no,
            counterpartyAccountId: buyer_account_id,
            counterpartyName: order.buyer_name,
            description: `คืนเงินพักกลาง (ลูกค้ายกเลิกออเดอร์ #${order.order_no})`,
            metadata: { reason },
            createdBy: buyer_account_id
        });

        await client.query(
            `UPDATE shop_orders
             SET status = 'CANCELLED', escrow_status = 'REFUNDED', reject_reason = $1, updated_at = NOW()
             WHERE order_id = $2`,
            [reason, order_id]
        );

        await client.query(
            `INSERT INTO wallet_transactions (
                wallet_id, account_id, tx_ref, tx_type, direction,
                amount, balance_before, balance_after,
                reference_type, reference_id, counterparty_name,
                description, note, status, created_by
            ) VALUES (
                $1, $2, $3, 'SHOP_ESCROW_REFUND', 'IN',
                $4, $5, $6,
                'SHOP_ORDER', $7, $8,
                $9, $10, 'COMPLETED', $11
            )`,
            [
                wallet.wallet_id,
                String(buyer_account_id),
                `REF-${order.order_no}-IN`,
                refundAmount,
                balBefore,
                balAfter,
                String(order.order_id),
                order.shop_name,
                `คืนเงินอัตโนมัติ ยกเลิกคำสั่งซื้อ #${order.order_no}`,
                `คืนเงินอัตโนมัติ (ยกเลิกออเดอร์ #${order.order_no})`,
                buyer_account_id
            ]
        );

        await client.query(
            `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
             VALUES ($1, 'PENDING', 'CANCELLED', $2, 'BUYER', $3)`,
            [order.order_id, buyer_account_id, reason]
        );

        await client.query('COMMIT');
        return res.json({ success: true, wallet_balance: balAfter });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// ============================================================================
// 📦 API จัดการออเดอร์ฝั่งเจ้าของร้านค้า (Merchant Orders)
// ============================================================================

// 1. ดึงรายการออเดอร์ของร้านแบบวันต่อวัน + สรุปยอดรายวัน (GP / ค่าส่ง / รับสุทธิ)
app.get('/api/merchant/shops/:shop_id/orders', async (req, res) => {
    const { shop_id } = req.params;
    const dateStr = req.query.date || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });

    try {
        const ordersRes = await pgPool.query(
            `SELECT
                o.*,
                (
                    SELECT cpm.image_url
                    FROM user_accounts ua
                    LEFT JOIN user_profiles up ON ua.profile_id = up.profile_id
                    LEFT JOIN citizen_profiles_media cpm ON cpm.profile_id = up.profile_id AND cpm.is_active = TRUE
                    WHERE ua.account_id = o.buyer_account_id
                    ORDER BY cpm.uploaded_at DESC
                    LIMIT 1
                ) AS buyer_avatar_url,
                COALESCE(
                    (SELECT json_agg(oi ORDER BY oi.created_at ASC)
                     FROM shop_order_items oi
                     WHERE oi.order_id = o.order_id),
                    '[]'::json
                ) AS items,
                COALESCE(
                    (SELECT json_agg(ev ORDER BY ev.created_at ASC)
                     FROM shop_order_evidences ev
                     WHERE ev.order_id = o.order_id),
                    '[]'::json
                ) AS evidences
             FROM shop_orders o
             WHERE o.shop_id = $1
               AND (o.created_at AT TIME ZONE 'Asia/Bangkok')::date = $2::date
             ORDER BY
               CASE o.status
                 WHEN 'PENDING' THEN 1
                 WHEN 'PREPARING' THEN 2
                 WHEN 'PACKING' THEN 3
                 WHEN 'READY_FOR_PICKUP' THEN 4
                 WHEN 'DELIVERING' THEN 5
                 WHEN 'COMPLETED' THEN 6
                 ELSE 7
               END,
               o.queue_number ASC`,
            [shop_id, dateStr]
        );

        const orders = ordersRes.rows;

        // สรุปยอดรายวัน (นับเฉพาะออเดอร์ที่ไม่ถูกยกเลิก/ปฏิเสธ)
        const activeOrders = orders.filter((o) => !['REJECTED', 'CANCELLED'].includes(o.status));
        const summary = {
            date: dateStr,
            total_orders: orders.length,
            active_orders: activeOrders.length,
            pending_count: orders.filter((o) => o.status === 'PENDING').length,
            subtotal_sum: Number(activeOrders.reduce((s, o) => s + Number(o.subtotal_amount || 0), 0).toFixed(2)),
            gp_sum: Number(activeOrders.reduce((s, o) => s + Number(o.gp_amount || 0), 0).toFixed(2)),
            system_fee_sum: Number(activeOrders.reduce((s, o) => s + Number(o.system_fee_amount || 0), 0).toFixed(2)),
            delivery_fee_sum: Number(activeOrders.reduce((s, o) => s + Number(o.delivery_fee || 0), 0).toFixed(2)),
            merchant_net_sum: Number(activeOrders.reduce((s, o) => s + Number(o.merchant_net_amount || 0), 0).toFixed(2))
        };

        return res.json({ success: true, summary, orders });
    } catch (err) {
        console.error('[MERCHANT] GET orders error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 2. ร้านค้ากด "รับออเดอร์" → ส่งเข้าครัว/คลัง + เริ่มนับถอยหลังเวลาทำ/แพ็ค
app.post('/api/merchant/orders/:order_id/accept', async (req, res) => {
    const { order_id } = req.params;
    const { merchant_account_id, prep_minutes = 15, pack_minutes = 5 } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const ordRes = await client.query(
            `SELECT o.*, s.owner_account_id
             FROM shop_orders o
             JOIN shops s ON o.shop_id = s.shop_id
             WHERE o.order_id = $1 FOR UPDATE`,
            [order_id]
        );
        if (ordRes.rowCount === 0) throw new Error('ไม่พบคำสั่งซื้อ');
        const order = ordRes.rows[0];
        if (String(order.owner_account_id) !== String(merchant_account_id)) {
            throw new Error('คุณไม่มีสิทธิ์จัดการออเดอร์นี้');
        }
        if (order.status !== 'PENDING') {
            throw new Error('ออเดอร์นี้ไม่ได้อยู่ในสถานะรอรับแล้ว');
        }

        const prepMin = Math.max(1, parseInt(prep_minutes, 10) || 15);
        const packMin = Math.max(1, parseInt(pack_minutes, 10) || 5);

        // ตรวจว่ากดรับเกินเวลา SLA หรือไม่
        if (order.accept_deadline_at && new Date() > new Date(order.accept_deadline_at)) {
            const overdueSec = Math.floor((Date.now() - new Date(order.accept_deadline_at).getTime()) / 1000);
            await client.query(
                `INSERT INTO shop_order_sla_reports (order_id, stage, responsible_role, responsible_account_id, deadline_at, actual_at, overdue_seconds)
                 VALUES ($1, 'ACCEPT', 'MERCHANT', $2, $3, NOW(), $4)`,
                [order_id, merchant_account_id, order.accept_deadline_at, overdueSec]
            );
        }

        const updRes = await client.query(
            `UPDATE shop_orders
             SET status = 'PREPARING',
                 accepted_at = NOW(),
                 prep_minutes = $1::int,
                 pack_minutes = $2::int,
                 prep_deadline_at = NOW() + ($1::int * INTERVAL '1 minute'),
                 pack_deadline_at = NOW() + (($1::int + $2::int) * INTERVAL '1 minute'),
                 updated_at = NOW()
             WHERE order_id = $3
             RETURNING *`,
            [prepMin, packMin, order_id]
        );

        await client.query(
            `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
             VALUES ($1, 'PENDING', 'PREPARING', $2, 'MERCHANT', $3)`,
            [order_id, merchant_account_id, `ร้านรับออเดอร์แล้ว คิวที่ #${order.queue_number} (เวลาทำ ${prepMin} นาที / แพ็ค ${packMin} นาที)`]
        );

        await client.query('COMMIT');
        return res.json({ success: true, order: updRes.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 3. ร้านค้ากด "ไม่รับออเดอร์" → ระบุเหตุผล + คืนเงินจาก locked_balance กลับเข้ากระเป๋าลูกค้าทันที
app.post('/api/merchant/orders/:order_id/reject', async (req, res) => {
    const { order_id } = req.params;
    const { merchant_account_id, reject_reason } = req.body;

    if (!reject_reason || !reject_reason.trim()) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุเหตุผลที่ไม่รับออเดอร์' });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const ordRes = await client.query(
            `SELECT o.*, s.owner_account_id, s.shop_name
             FROM shop_orders o
             JOIN shops s ON o.shop_id = s.shop_id
             WHERE o.order_id = $1 FOR UPDATE`,
            [order_id]
        );
        if (ordRes.rowCount === 0) throw new Error('ไม่พบคำสั่งซื้อ');
        const order = ordRes.rows[0];
        if (String(order.owner_account_id) !== String(merchant_account_id)) {
            throw new Error('คุณไม่มีสิทธิ์จัดการออเดอร์นี้');
        }
        if (order.status !== 'PENDING') {
            throw new Error('ไม่สามารถปฏิเสธออเดอร์ในสถานะนี้ได้');
        }

        // คืนเงินให้ลูกค้าอัตโนมัติ
        const wRes = await client.query(
            `SELECT wallet_id, balance, COALESCE(locked_balance, 0) AS locked_balance
             FROM wallets
             WHERE account_id = $1 AND (status IS NULL OR status = 'ACTIVE')
             ORDER BY CASE WHEN owner_type IN ('PERSONAL', 'USER', 'CITIZEN') THEN 0 ELSE 1 END, created_at ASC
             LIMIT 1 FOR UPDATE`,
            [order.buyer_account_id]
        );

        if (wRes.rowCount > 0) {
            const wallet = wRes.rows[0];
            const refundAmount = Number(order.total_amount);
            const balBefore = Number(wallet.balance);
            const balAfter = Number((balBefore + refundAmount).toFixed(2));
            const newLocked = Math.max(0, Number((Number(wallet.locked_balance) - refundAmount).toFixed(2)));

            await client.query(
                `UPDATE wallets SET balance = $1, locked_balance = $2, updated_at = NOW() WHERE wallet_id = $3`,
                [balAfter, newLocked, wallet.wallet_id]
            );

            // ตัดเงินออกจากกองกลางระบบ (SYS_ESCROW_POOL) คืนลูกค้ากรณีร้านไม่รับ
            await recordSystemWalletTx(client, {
                walletCode: 'SYS_ESCROW_POOL',
                direction: 'DEBIT',
                category: 'ESCROW_REFUND',
                amount: refundAmount,
                txRef: `SYS-ESC-REJ-${order.order_no}`,
                referenceType: 'SHOP_ORDER',
                referenceId: order.order_id,
                orderNo: order.order_no,
                counterpartyAccountId: order.buyer_account_id,
                counterpartyName: order.buyer_name,
                description: `คืนเงินพักกลาง (ร้านไม่รับออเดอร์ #${order.order_no}: ${reject_reason.trim()})`,
                metadata: { shop_name: order.shop_name, reject_reason: reject_reason.trim() },
                createdBy: merchant_account_id
            });

            await client.query(
                `INSERT INTO wallet_transactions (
                    wallet_id, account_id, tx_ref, tx_type, direction,
                    amount, balance_before, balance_after,
                    reference_type, reference_id, counterparty_name,
                    description, note, status, created_by
                ) VALUES (
                    $1, $2, $3, 'SHOP_ESCROW_REFUND', 'IN',
                    $4, $5, $6,
                    'SHOP_ORDER', $7, $8,
                    $9, $10, 'COMPLETED', $11
                )`,
                [
                    wallet.wallet_id,
                    String(order.buyer_account_id),
                    `REJ-${order.order_no}`,
                    refundAmount,
                    balBefore,
                    balAfter,
                    String(order.order_id),
                    order.shop_name,
                    `คืนเงินอัตโนมัติ (ร้านไม่รับออเดอร์ #${order.order_no})`,
                    `คืนเงินอัตโนมัติ ร้านไม่รับออเดอร์ #${order.order_no} (${reject_reason.trim()})`,
                    merchant_account_id
                ]
            );
        }

        const updRes = await client.query(
            `UPDATE shop_orders
             SET status = 'REJECTED', escrow_status = 'REFUNDED', reject_reason = $1, updated_at = NOW()
             WHERE order_id = $2
             RETURNING *`,
            [reject_reason.trim(), order_id]
        );

        await client.query(
            `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
             VALUES ($1, 'PENDING', 'REJECTED', $2, 'MERCHANT', $3)`,
            [order_id, merchant_account_id, `ร้านไม่รับออเดอร์: ${reject_reason.trim()} (คืนเงินลูกค้าแล้ว)`]
        );

        await client.query('COMMIT');
        return res.json({ success: true, order: updRes.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 4. ร้านค้าเตรียม/แพ็คเสร็จ + แนบรูปก่อน-หลังแพ็ค → ส่งเข้ากระดานรับงานไรเดอร์ (READY_FOR_PICKUP)
app.post('/api/merchant/orders/:order_id/ready', async (req, res) => {
    const { order_id } = req.params;
    const { merchant_account_id, before_pack_url, after_pack_url } = req.body;

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');

        const ordRes = await client.query(
            `SELECT o.*, s.owner_account_id
             FROM shop_orders o
             JOIN shops s ON o.shop_id = s.shop_id
             WHERE o.order_id = $1 FOR UPDATE`,
            [order_id]
        );
        if (ordRes.rowCount === 0) throw new Error('ไม่พบคำสั่งซื้อ');
        const order = ordRes.rows[0];
        if (String(order.owner_account_id) !== String(merchant_account_id)) {
            throw new Error('คุณไม่มีสิทธิ์จัดการออเดอร์นี้');
        }
        if (order.fulfillment_type === 'DELIVERY' && (!before_pack_url || !after_pack_url)) {
            throw new Error('ออเดอร์จัดส่งต้องแนบรูปก่อนแพ็คและหลังแพ็คให้ครบก่อนส่งเข้ากระดานรับงาน');
        }

        if (before_pack_url) {
            await client.query(
                `INSERT INTO shop_order_evidences (order_id, evidence_type, uploaded_by_account_id, uploader_role, image_url, caption)
                 VALUES ($1, 'BEFORE_PACK', $2, 'MERCHANT', $3, 'ภาพสินค้าก่อนแพ็ค')`,
                [order_id, merchant_account_id, before_pack_url]
            );
        }
        if (after_pack_url) {
            await client.query(
                `INSERT INTO shop_order_evidences (order_id, evidence_type, uploaded_by_account_id, uploader_role, image_url, caption)
                 VALUES ($1, 'AFTER_PACK', $2, 'MERCHANT', $3, 'ภาพสินค้าหลังแพ็คพร้อมส่ง')`,
                [order_id, merchant_account_id, after_pack_url]
            );
        }

        // ตรวจว่าแพ็คเสร็จเกินเวลา SLA หรือไม่
        if (order.pack_deadline_at && new Date() > new Date(order.pack_deadline_at)) {
            const overdueSec = Math.floor((Date.now() - new Date(order.pack_deadline_at).getTime()) / 1000);
            await client.query(
                `INSERT INTO shop_order_sla_reports (order_id, stage, responsible_role, responsible_account_id, deadline_at, actual_at, overdue_seconds)
                 VALUES ($1, 'PACK', 'MERCHANT', $2, $3, NOW(), $4)`,
                [order_id, merchant_account_id, order.pack_deadline_at, overdueSec]
            );
        }

        const updRes = await client.query(
            `UPDATE shop_orders
             SET status = 'READY_FOR_PICKUP',
                 packed_at = NOW(),
                 updated_at = NOW()
             WHERE order_id = $1
             RETURNING *`,
            [order_id]
        );

        await client.query(
            `INSERT INTO shop_order_status_logs (order_id, from_status, to_status, actor_account_id, actor_role, note)
             VALUES ($1, $2, 'READY_FOR_PICKUP', $3, 'MERCHANT', 'เตรียม/แพ็คสินค้าเสร็จสิ้น ส่งเข้ากระดานรับงานแล้ว')`,
            [order_id, order.status, merchant_account_id]
        );

        await client.query('COMMIT');
        return res.json({ success: true, order: updRes.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// ============================================================================
// 📱 API ติดตามออเดอร์แบบเรียลไทม์ฝั่งลูกค้า (Buyer My Orders)
// ============================================================================
app.get('/api/shops/my-orders', async (req, res) => {
    const accountId = req.query.account_id;
    if (!accountId) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ account_id' });
    }

    try {
        const result = await pgPool.query(
            `SELECT
                o.*,
                s.shop_name,
                s.cover_image_url AS shop_cover_url,
                s.phone AS shop_phone,
                s.address AS shop_address,
                s.lat AS shop_lat,
                s.lng AS shop_lng,
                COALESCE(
                    (SELECT json_agg(oi ORDER BY oi.created_at ASC)
                     FROM shop_order_items oi
                     WHERE oi.order_id = o.order_id),
                    '[]'::json
                ) AS items,
                COALESCE(
                    (SELECT json_agg(ev ORDER BY ev.created_at ASC)
                     FROM shop_order_evidences ev
                     WHERE ev.order_id = o.order_id),
                    '[]'::json
                ) AS evidences,
                COALESCE(
                    (SELECT json_agg(lg ORDER BY lg.created_at ASC)
                     FROM shop_order_status_logs lg
                     WHERE lg.order_id = o.order_id),
                    '[]'::json
                ) AS logs
             FROM shop_orders o
             JOIN shops s ON o.shop_id = s.shop_id
             WHERE o.buyer_account_id = $1
             ORDER BY o.created_at DESC
             LIMIT 30`,
            [accountId]
        );

        const orders = result.rows;
        const activeCount = orders.filter(
            (o) => !['COMPLETED', 'REJECTED', 'CANCELLED'].includes(o.status)
        ).length;

        return res.json({ success: true, active_count: activeCount, orders });
    } catch (err) {
        console.error('[SHOP] GET /api/shops/my-orders error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});



// ============================================================================
// 🏦 ระบบกระเป๋าเงินกองกลางและรายได้แพลตฟอร์ม (Super Admin System Treasury)
// ============================================================================

/**
 * ฟังก์ชันกลางสำหรับบันทึกเงินเข้า-ออกกระเป๋าเงินระบบ (เรียกใช้ภายใน Transaction client)
 * @param {object} client - PostgreSQL transaction client (pgPool.connect())
 * @param {object} opts
 */
async function recordSystemWalletTx(client, {
    walletCode,
    direction, // 'CREDIT' (เข้า) | 'DEBIT' (ออก)
    category,  // 'ESCROW_HOLD' | 'ESCROW_REFUND' | 'ESCROW_RELEASE' | 'GP_FEE' | 'SYSTEM_FEE' | 'RIDER_FEE' | 'ADS_REVENUE' | 'PARKGATE_SALE' | 'SHOP_REG' | 'RIDER_REG' | 'TREASURY_WITHDRAW'
    amount,
    txRef,
    referenceType = null,
    referenceId = null,
    orderNo = null,
    counterpartyAccountId = null,
    counterpartyName = null,
    description = '',
    metadata = {},
    createdBy = 'SYSTEM'
}) {
    const numAmount = Number(Number(amount || 0).toFixed(2));
    if (numAmount <= 0) return null;

    // ป้องกันการบันทึกซ้ำจาก txRef เดียวกัน (Idempotency)
    const dupRes = await client.query(
        `SELECT sys_tx_id FROM sys_wallet_transactions WHERE tx_ref = $1 LIMIT 1`,
        [txRef]
    );
    if (dupRes.rowCount > 0) return dupRes.rows[0];

    const wRes = await client.query(
        `SELECT * FROM sys_wallets WHERE wallet_code = $1 FOR UPDATE`,
        [walletCode]
    );
    if (wRes.rowCount === 0) {
        throw new Error(`ไม่พบกระเป๋าเงินระบบรหัส: ${walletCode}`);
    }

    const w = wRes.rows[0];
    const balBefore = Number(w.balance);
    const balAfter = direction === 'CREDIT'
        ? Number((balBefore + numAmount).toFixed(2))
        : Number((balBefore - numAmount).toFixed(2));

    if (direction === 'DEBIT' && balAfter < 0) {
        throw new Error(`ยอดเงินในกระเป๋าระบบ ${walletCode} ไม่เพียงพอ (คงเหลือ ${balBefore})`);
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
            direction === 'CREDIT' ? numAmount : 0,
            direction === 'DEBIT' ? numAmount : 0,
            w.sys_wallet_id
        ]
    );

    const txRes = await client.query(
        `INSERT INTO sys_wallet_transactions (
            sys_wallet_id, wallet_code, tx_ref, direction, category,
            amount, balance_before, balance_after,
            reference_type, reference_id, order_no,
            counterparty_account_id, counterparty_name,
            description, metadata, created_by
        ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8,
            $9, $10, $11,
            $12, $13,
            $14, $15, $16
        ) RETURNING *`,
        [
            w.sys_wallet_id,
            walletCode,
            txRef,
            direction,
            category,
            numAmount,
            balBefore,
            balAfter,
            referenceType,
            referenceId ? String(referenceId) : null,
            orderNo,
            counterpartyAccountId ? String(counterpartyAccountId) : null,
            counterpartyName,
            description,
            JSON.stringify(metadata || {}),
            createdBy ? String(createdBy) : 'SYSTEM'
        ]
    );

    return txRes.rows[0];
}

// 1. [Super Admin] ดูภาพรวมกระเป๋าเงินระบบทั้งหมด + ตรวจกระทบยอด Escrow อัตโนมัติ + สรุปรายได้แยกหมวด
app.get('/api/admin/system-wallets/summary', async (req, res) => {
    const { start_date, end_date } = req.query;
    try {
        // ดึงกระเป๋าเงินระบบทั้ง 8 ใบ
        const walletsRes = await pgPool.query(
            `SELECT * FROM sys_wallets ORDER BY
                CASE WHEN wallet_group = 'ESCROW' THEN 0 ELSE 1 END,
                wallet_code ASC`
        );
        const wallets = walletsRes.rows;
        const escrowWallet = wallets.find((w) => w.wallet_code === 'SYS_ESCROW_POOL') || null;
        const revenueWallets = wallets.filter((w) => w.wallet_group === 'REVENUE');

        // ตรวจกระทบยอดจริงจากออเดอร์ที่ยัง HELD อยู่ (Audit Cross-check)
        const activeEscrowRes = await pgPool.query(
            `SELECT
                COUNT(*)::int AS held_orders_count,
                COALESCE(SUM(total_amount), 0) AS held_orders_sum
             FROM shop_orders
             WHERE escrow_status = 'HELD'`
        );
        const actualHeldSum = Number(activeEscrowRes.rows[0]?.held_orders_sum || 0);
        const escrowLedgerBal = Number(escrowWallet?.balance || 0);
        const escrowDiff = Number((escrowLedgerBal - actualHeldSum).toFixed(2));

        // สรุปยอดเข้า-ออกตามช่วงเวลา (ค่าเริ่มต้น = วันนี้เวลาไทย)
        const dateFilterClause = start_date && end_date
            ? `AND (created_at AT TIME ZONE 'Asia/Bangkok')::date BETWEEN $1::date AND $2::date`
            : `AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date`;
        const dateParams = start_date && end_date ? [start_date, end_date] : [];

        const periodRes = await pgPool.query(
            `SELECT
                wallet_code,
                category,
                direction,
                COUNT(*)::int AS tx_count,
                COALESCE(SUM(amount), 0) AS total_amount
             FROM sys_wallet_transactions
             WHERE 1=1 ${dateFilterClause}
             GROUP BY wallet_code, category, direction
             ORDER BY wallet_code ASC`,
            dateParams
        );

        // สรุปรวมรายได้ทุกหมวดสะสม
        const totalRevenueBalance = Number(
            revenueWallets.reduce((sum, w) => sum + Number(w.balance || 0), 0).toFixed(2)
        );
        const totalRevenueAllTime = Number(
            revenueWallets.reduce((sum, w) => sum + Number(w.total_in || 0), 0).toFixed(2)
        );

        return res.json({
            success: true,
            overview: {
                escrow_balance: escrowLedgerBal,
                actual_held_orders_count: activeEscrowRes.rows[0]?.held_orders_count || 0,
                actual_held_orders_sum: actualHeldSum,
                escrow_reconcile_diff: escrowDiff, // ถ้า = 0 แปลว่าบัญชีตรงเป๊ะ 100%
                total_revenue_balance: totalRevenueBalance,
                total_revenue_all_time: totalRevenueAllTime
            },
            escrow_wallet: escrowWallet,
            revenue_wallets: revenueWallets,
            period_breakdown: periodRes.rows
        });
    } catch (err) {
        console.error('[SYS_WALLET] GET /summary error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 2. [Super Admin] ดึงประวัติเดินบัญชีระบบ (กรองตามกระเป๋า / หมวดรายได้ / วันที่ / ค้นหา)
app.get('/api/admin/system-wallets/transactions', async (req, res) => {
    const {
        wallet_code,
        category,
        direction,
        start_date,
        end_date,
        search,
        limit = 50,
        offset = 0
    } = req.query;

    try {
        const conds = [];
        const params = [];

        if (wallet_code) {
            params.push(wallet_code);
            conds.push(`t.wallet_code = $${params.length}`);
        }
        if (category) {
            params.push(category);
            conds.push(`t.category = $${params.length}`);
        }
        if (direction) {
            params.push(direction);
            conds.push(`t.direction = $${params.length}`);
        }
        if (start_date) {
            params.push(start_date);
            conds.push(`(t.created_at AT TIME ZONE 'Asia/Bangkok')::date >= $${params.length}::date`);
        }
        if (end_date) {
            params.push(end_date);
            conds.push(`(t.created_at AT TIME ZONE 'Asia/Bangkok')::date <= $${params.length}::date`);
        }
        if (search && search.trim()) {
            params.push(`%${search.trim()}%`);
            conds.push(
                `(t.tx_ref ILIKE $${params.length} OR t.order_no ILIKE $${params.length} OR t.counterparty_name ILIKE $${params.length} OR t.description ILIKE $${params.length})`
            );
        }

        const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
        const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
        const safeOffset = Math.max(0, parseInt(offset, 10) || 0);

        const countRes = await pgPool.query(
            `SELECT COUNT(*)::int AS total FROM sys_wallet_transactions t ${whereSql}`,
            params
        );

        params.push(safeLimit, safeOffset);
        const listRes = await pgPool.query(
            `SELECT t.*, w.wallet_name, w.wallet_group
             FROM sys_wallet_transactions t
             JOIN sys_wallets w ON t.sys_wallet_id = w.sys_wallet_id
             ${whereSql}
             ORDER BY t.created_at DESC
             LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params
        );

        return res.json({
            success: true,
            total: countRes.rows[0]?.total || 0,
            transactions: listRes.rows
        });
    } catch (err) {
        console.error('[SYS_WALLET] GET /transactions error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// 3. [Super Admin] บันทึกรายได้เข้ากระเป๋าระบบ (ค่าโฆษณา / ขาย Parkgate / ลงทะเบียนร้าน / ลงทะเบียนไรเดอร์)
//    หรือเบิกถอนรายได้บริษัท (ห้ามเบิกจาก SYS_ESCROW_POOL โดยเด็ดขาด)
app.post('/api/admin/system-wallets/record', async (req, res) => {
    const {
        wallet_code,
        direction, // 'CREDIT' | 'DEBIT'
        category,
        amount,
        reference_type,
        reference_id,
        counterparty_account_id,
        counterparty_name,
        description,
        admin_account_id
    } = req.body;

    if (!wallet_code || !['CREDIT', 'DEBIT'].includes(direction) || Number(amount) <= 0) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วนหรือจำนวนเงินไม่ถูกต้อง' });
    }
    if (wallet_code === 'SYS_ESCROW_POOL') {
        return res.status(403).json({
            success: false,
            message: 'ห้ามปรับยอดหรือเบิกถอนจากกองกลาง Escrow โดยตรง ต้องทำผ่านระบบออเดอร์เท่านั้น'
        });
    }

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const txRef = `SYS-${wallet_code.replace('SYS_', '')}-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
        const tx = await recordSystemWalletTx(client, {
            walletCode: wallet_code,
            direction,
            category: category || (direction === 'DEBIT' ? 'TREASURY_WITHDRAW' : 'MANUAL_REVENUE'),
            amount: Number(amount),
            txRef,
            referenceType: reference_type || 'ADMIN_ENTRY',
            referenceId: reference_id || txRef,
            counterpartyAccountId: counterparty_account_id,
            counterpartyName: counterparty_name || 'Super Admin',
            description: description || (direction === 'DEBIT' ? 'เบิกถอนรายได้แพลตฟอร์ม' : 'บันทึกรายได้เข้าระบบ'),
            createdBy: admin_account_id || 'SUPER_ADMIN'
        });
        await client.query('COMMIT');
        return res.json({ success: true, transaction: tx });
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});


// ============================================================================
// 🏪 [Super Admin] รายงานคำขอเปิดร้านค้าทั้งหมด (ดึงครบทุกคอลัมน์) + อนุมัติ/ไม่อนุมัติ
// ============================================================================

app.get('/api/admin/shops/requests-report', async (req, res) => {
    const { status, search } = req.query;
    try {
        // ดึงข้อมูลทั้งหมดจากตาราง shops ครบทุกคอลัมน์
        const allRes = await pgPool.query(
            `SELECT * FROM shops ORDER BY created_at DESC`
        );
        let rows = allRes.rows || [];

        // สรุปจำนวนตามสถานะ (รองรับทั้ง PENDING / APPROVED / ACTIVE / REJECTED / SUSPENDED)
        const summary = {
            total: rows.length,
            pending: 0,
            approved: 0,
            rejected: 0,
            other: 0
        };

        rows.forEach((r) => {
            const st = String(r.status || r.approval_status || '').toUpperCase();
            if (['PENDING', 'WAITING', 'REVIEW', 'SUBMITTED'].includes(st)) {
                summary.pending += 1;
            } else if (['APPROVED', 'ACTIVE', 'OPEN'].includes(st)) {
                summary.approved += 1;
            } else if (['REJECTED', 'SUSPENDED', 'BANNED', 'CANCELLED', 'INACTIVE'].includes(st)) {
                summary.rejected += 1;
            } else {
                summary.other += 1;
            }
        });

        // กรองตามสถานะ
        if (status && status !== 'ALL') {
            const target = String(status).toUpperCase();
            rows = rows.filter((r) => {
                const st = String(r.status || r.approval_status || '').toUpperCase();
                if (target === 'PENDING') return ['PENDING', 'WAITING', 'REVIEW', 'SUBMITTED'].includes(st);
                if (target === 'APPROVED') return ['APPROVED', 'ACTIVE', 'OPEN'].includes(st);
                if (target === 'REJECTED') return ['REJECTED', 'SUSPENDED', 'BANNED', 'CANCELLED', 'INACTIVE'].includes(st);
                return st === target;
            });
        }

        // กรองตามคำค้นหา (ค้นหาครอบคลุมทุกฟิลด์ที่เป็นข้อความ)
        if (search && search.trim()) {
            const q = search.trim().toLowerCase();
            rows = rows.filter((r) =>
                Object.values(r).some((val) =>
                    val !== null && val !== undefined && String(val).toLowerCase().includes(q)
                )
            );
        }

        return res.json({
            success: true,
            summary,
            total: rows.length,
            shops: rows
        });
    } catch (err) {
        console.error('[ADMIN_SHOPS] GET /requests-report error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});
// อัปเดตสถานะคำขอเปิดร้าน (อนุมัติ / ไม่อนุมัติ / ระงับ)
app.patch('/api/admin/shops/:shop_id/status', async (req, res) => {
    const { shop_id } = req.params;
    const { status } = req.body;

    if (!shop_id || !status) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ shop_id และ status' });
    }

    try {
        const updRes = await pgPool.query(
            `UPDATE shops
             SET status = $1::text,
                 approved_at = CASE WHEN $1::text = 'APPROVED' THEN COALESCE(approved_at, NOW()) ELSE approved_at END,
                 updated_at = NOW()
             WHERE shop_id::text = $2::text
             RETURNING *`,
            [String(status).toUpperCase(), String(shop_id)]
        );
        if (updRes.rowCount === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบร้านค้าที่ระบุ' });
        }
        return res.json({ success: true, shop: updRes.rows[0] });
    } catch (err) {
        console.error('[ADMIN_SHOPS] PATCH /status error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// ============================================================================
// 📊 [Super Admin] รายงานวิเคราะห์ร้านค้า: ยอดขายรายวัน/เดือน/ปี + ยกเลิก + สินค้าออนไลน์/ออฟไลน์ + พื้นที่
// ============================================================================
async function detectProductTable() {
    const candidates = ['shop_menu_items', 'shop_products', 'products', 'shop_items', 'shop_menus'];
    for (const tbl of candidates) {
        const chk = await pgPool.query(`SELECT to_regclass($1) AS t`, [`public.${tbl}`]);
        if (chk.rows[0]?.t) return tbl;
    }
    return null;
}

app.get('/api/admin/shops/analytics-overview', async (req, res) => {
    const { period = 'daily', start_date, end_date } = req.query;
    try {
        // 1) ดึงร้านค้าทั้งหมด + แนบชื่อประเภทร้านจาก shop_types (ถ้ามี)
        const shopsRes = await pgPool.query(`SELECT * FROM shops ORDER BY created_at DESC`);
        const shops = shopsRes.rows || [];

        const shopTypeMap = {};
        try {
            const stRes = await pgPool.query(`SELECT * FROM master_shop_types`);
            (stRes.rows || []).forEach((t) => {
                const id = String(t.shop_type_id || t.id || t.type_id || '');
                const name = t.name_th || t.type_name || t.shop_type_name || t.name || '';
                if (id && name) shopTypeMap[id] = name;
            });
        } catch {
            // ข้ามถ้าไม่มีตาราง shop_types
        }

        // 2) นับจำนวนสินค้า ออนไลน์ / ไม่ออนไลน์ ของแต่ละร้าน
        const productStatsMap = {};
        const prodTable = await detectProductTable();
        if (prodTable) {
            try {
                const pRes = await pgPool.query(`SELECT * FROM ${prodTable}`);
                (pRes.rows || []).forEach((p) => {
                    const sid = String(p.shop_id || '');
                    if (!sid) return;
                    if (!productStatsMap[sid]) {
                        productStatsMap[sid] = { total: 0, online: 0, offline: 0 };
                    }
                    const stUpper = String(p.status || 'ACTIVE').toUpperCase();
                    const isOnline =
                        p.is_available !== false &&
                        p.is_active !== false &&
                        p.is_online !== false &&
                        !['INACTIVE', 'OFFLINE', 'HIDDEN', 'DRAFT', 'DELETED'].includes(stUpper);

                    productStatsMap[sid].total += 1;
                    if (isOnline) productStatsMap[sid].online += 1;
                    else productStatsMap[sid].offline += 1;
                });
            } catch (prodErr) {
                console.warn(`[ADMIN_SHOPS] ${prodTable} query error:`, prodErr.message);
            }
        }

        // 3) ดึงออเดอร์ทั้งหมดในช่วงเวลาที่เลือก
        const orderConds = [];
        const orderParams = [];
        if (start_date) {
            orderParams.push(start_date);
            orderConds.push(`(created_at AT TIME ZONE 'Asia/Bangkok')::date >= $${orderParams.length}::date`);
        }
        if (end_date) {
            orderParams.push(end_date);
            orderConds.push(`(created_at AT TIME ZONE 'Asia/Bangkok')::date <= $${orderParams.length}::date`);
        }
        const whereOrder = orderConds.length > 0 ? `WHERE ${orderConds.join(' AND ')}` : '';

        let orders = [];
        try {
            const ordRes = await pgPool.query(
                `SELECT order_id, shop_id, status, total_amount, created_at
                 FROM shop_orders ${whereOrder} ORDER BY created_at DESC`,
                orderParams
            );
            orders = ordRes.rows || [];
        } catch (ordErr) {
            console.warn('[ADMIN_SHOPS] shop_orders query skipped:', ordErr.message);
        }

        const periodMap = {};
        const shopOrderMap = {};
        const salesSummary = {
            total_orders: 0,
            active_orders: 0,
            completed_orders: 0,
            gross_sales: 0,
            completed_sales: 0,
            cancelled_by_customer_count: 0,
            cancelled_by_customer_amount: 0,
            rejected_by_shop_count: 0,
            rejected_by_shop_amount: 0
        };

        orders.forEach((o) => {
            const amt = Number(o.total_amount || 0);
            const st = String(o.status || '').toUpperCase();
            const isCustCancel = st === 'CANCELLED';
            const isShopReject = st === 'REJECTED';
            const isCompleted = ['COMPLETED', 'DELIVERED'].includes(st);
            const isValidSale = !isCustCancel && !isShopReject;

            const bkkDate = new Date(o.created_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
            const pKey =
                period === 'yearly' ? bkkDate.slice(0, 4)
                : period === 'monthly' ? bkkDate.slice(0, 7)
                : bkkDate;

            if (!periodMap[pKey]) {
                periodMap[pKey] = {
                    period_key: pKey,
                    total_orders: 0,
                    valid_orders: 0,
                    gross_sales: 0,
                    completed_sales: 0,
                    cancelled_by_customer_count: 0,
                    cancelled_by_customer_amount: 0,
                    rejected_by_shop_count: 0,
                    rejected_by_shop_amount: 0
                };
            }

            const sid = String(o.shop_id || '');
            if (sid && !shopOrderMap[sid]) {
                shopOrderMap[sid] = {
                    total_orders: 0,
                    gross_sales: 0,
                    cancelled_by_customer_count: 0,
                    rejected_by_shop_count: 0
                };
            }

            salesSummary.total_orders += 1;
            periodMap[pKey].total_orders += 1;
            if (sid) shopOrderMap[sid].total_orders += 1;

            if (isCustCancel) {
                salesSummary.cancelled_by_customer_count += 1;
                salesSummary.cancelled_by_customer_amount += amt;
                periodMap[pKey].cancelled_by_customer_count += 1;
                periodMap[pKey].cancelled_by_customer_amount += amt;
                if (sid) shopOrderMap[sid].cancelled_by_customer_count += 1;
            } else if (isShopReject) {
                salesSummary.rejected_by_shop_count += 1;
                salesSummary.rejected_by_shop_amount += amt;
                periodMap[pKey].rejected_by_shop_count += 1;
                periodMap[pKey].rejected_by_shop_amount += amt;
                if (sid) shopOrderMap[sid].rejected_by_shop_count += 1;
            } else if (isValidSale) {
                salesSummary.active_orders += 1;
                salesSummary.gross_sales += amt;
                periodMap[pKey].valid_orders += 1;
                periodMap[pKey].gross_sales += amt;
                if (sid) shopOrderMap[sid].gross_sales += amt;
                if (isCompleted) {
                    salesSummary.completed_orders += 1;
                    salesSummary.completed_sales += amt;
                    periodMap[pKey].completed_sales += amt;
                }
            }
        });

        const enrichedShops = shops.map((s) => {
            const sid = String(s.shop_id);
            const resolvedTypeName =
                s.shop_type_name ||
                shopTypeMap[String(s.shop_type_id || '')] ||
                s.shop_type ||
                s.category ||
                'ร้านค้าประเภทอื่นๆ';

            const normLat = s.latitude ?? s.lat ?? s.shop_lat ?? null;
            const normLng = s.longitude ?? s.lng ?? s.shop_lng ?? null;

            return {
                ...s,
                latitude: normLat,
                longitude: normLng,
                shop_type_name: resolvedTypeName,
                product_stats: productStatsMap[sid] || { total: 0, online: 0, offline: 0 },
                order_stats: shopOrderMap[sid] || {
                    total_orders: 0,
                    gross_sales: 0,
                    cancelled_by_customer_count: 0,
                    rejected_by_shop_count: 0
                }
            };
        });

        const salesByPeriod = Object.values(periodMap).sort((a, b) =>
            b.period_key.localeCompare(a.period_key)
        );

        return res.json({
            success: true,
            period,
            detected_product_table: prodTable,
            sales_summary: salesSummary,
            sales_by_period: salesByPeriod,
            shops: enrichedShops
        });
    } catch (err) {
        console.error('[ADMIN_SHOPS] GET /analytics-overview error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ดึงรายการสินค้าในร้าน แยกสถานะ ออนไลน์ / ไม่ออนไลน์
app.get('/api/admin/shops/:shop_id/products-report', async (req, res) => {
    const { shop_id } = req.params;
    try {
        const prodTable = await detectProductTable();
        if (!prodTable) {
            return res.json({ success: true, total: 0, online_count: 0, offline_count: 0, online: [], offline: [] });
        }
        const resProd = await pgPool.query(
            `SELECT * FROM ${prodTable} WHERE shop_id::text = $1::text ORDER BY created_at DESC`,
            [String(shop_id)]
        );
        const rows = resProd.rows || [];
        const online = [];
        const offline = [];

        rows.forEach((p) => {
            const stUpper = String(p.status || 'ACTIVE').toUpperCase();
            const isOnline =
                p.is_available !== false &&
                p.is_active !== false &&
                p.is_online !== false &&
                !['INACTIVE', 'OFFLINE', 'HIDDEN', 'DRAFT', 'DELETED'].includes(stUpper);

            const item = { ...p, _is_online: isOnline };
            if (isOnline) online.push(item);
            else offline.push(item);
        });

        return res.json({
            success: true,
            total: rows.length,
            online_count: online.length,
            offline_count: offline.length,
            online,
            offline
        });
    } catch (err) {
        console.error('[ADMIN_SHOPS] GET /products-report error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
});


// 8. [Admin] ดึงสถานะการลงทะเบียนของทุกหมู่บ้านในตำบลที่เลือก
app.get('/api/v3/admin/tambon-status/:tambonId', async (req, res) => {
    const tambonId = parseInt(req.params.tambonId, 10);
    if (!tambonId) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุ tambon_id' });
    }
    try {
        const result = await pgPool.query(`
            SELECT
                v.village_id::text AS village_id,
                COALESCE(v.village_no, '') AS village_no,
                COALESCE(v.village_name, '') AS village_name,
                v.registered_at,
                (
                    v.headman_account_id IS NOT NULL
                    OR v.registered_at IS NOT NULL
                    OR v.is_approved_by_admin = true
                ) AS is_registered
            FROM villages v
            WHERE v.tambon_id = $1
            ORDER BY
                (v.headman_account_id IS NOT NULL OR v.registered_at IS NOT NULL OR v.is_approved_by_admin = true) DESC,
                NULLIF(regexp_replace(COALESCE(v.village_no, ''), '[^0-9]', '', 'g'), '')::int ASC NULLS LAST,
                v.village_name ASC
        `, [tambonId]);

        const rows = result.rows || [];
        const registeredCount = rows.filter((r) => r.is_registered).length;

        res.json({
            success: true,
            total_villages: rows.length,
            registered_count: registeredCount,
            unregistered_count: rows.length - registeredCount,
            data: rows,
        });
    } catch (err) {
        console.error('V3 Admin Tambon Status Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


// 9. [Admin] ดึงตัวเลือกพื้นที่ (จังหวัด / อำเภอ / ตำบล) สำหรับตัวกรองติดตามรายตำบล
app.get('/api/v3/admin/areas/provinces', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT DISTINCT p.province_id, p.province_name_th
            FROM sys_provinces p
            INNER JOIN sys_amphures a ON a.province_id = p.province_id
            INNER JOIN sys_tambons t ON t.amphure_id = a.amphure_id
            INNER JOIN villages v ON v.tambon_id = t.tambon_id
            ORDER BY p.province_name_th ASC
        `);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/v3/admin/areas/amphures/:provinceId', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT DISTINCT a.amphure_id, a.amphure_name_th
            FROM sys_amphures a
            INNER JOIN sys_tambons t ON t.amphure_id = a.amphure_id
            INNER JOIN villages v ON v.tambon_id = t.tambon_id
            WHERE a.province_id = $1
            ORDER BY a.amphure_name_th ASC
        `, [req.params.provinceId]);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/v3/admin/areas/tambons/:amphureId', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT
                t.tambon_id,
                t.tambon_name_th,
                COUNT(v.village_id)::int AS total_villages,
                COUNT(v.village_id) FILTER (
                    WHERE v.headman_account_id IS NOT NULL
                       OR v.registered_at IS NOT NULL
                       OR v.is_approved_by_admin = true
                )::int AS registered_villages
            FROM sys_tambons t
            INNER JOIN villages v ON v.tambon_id = t.tambon_id
            WHERE t.amphure_id = $1
            GROUP BY t.tambon_id, t.tambon_name_th
            ORDER BY t.tambon_name_th ASC
        `, [req.params.amphureId]);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// =========================================================================
// 💧 ระบบคำขอใช้น้ำประปาใหม่ & เปลี่ยนมิเตอร์เสียหาย
// =========================================================================

// 1. เช็กสิทธิ์การแสดงเมนู "คำขอใช้น้ำประปาหมู่บ้าน" + ดึงข้อมูลครบชุดของประชาชน
app.get('/api/water/request-eligibility', async (req, res) => {
    const { account_id, village_id } = req.query;
    if (!account_id || !village_id) {
        return res.status(400).json({ success: false, message: 'ข้อมูลไม่ครบถ้วน' });
    }
    try {
        // 1) เช็กว่าหมู่บ้านนี้มีคณะกรรมการประปาหรือยัง
        const commRes = await pgPool.query(`
            SELECT 1 FROM village_committee_members
            WHERE village_id = $1::uuid AND is_active = true
              AND (committee_type ILIKE '%WATER%' OR position_name ILIKE '%ประปา%')
            LIMIT 1
        `, [village_id]);
        const hasWaterCommittee = commRes.rows.length > 0;

        // 2) เช็กว่าผู้ใช้คนนี้เป็นเจ้าของมิเตอร์น้ำอยู่แล้วหรือไม่
        const meterRes = await pgPool.query(`
            SELECT water_user_id, meter_no FROM water_users
            WHERE village_id = $1::uuid AND account_id = $2::uuid
              AND COALESCE(status, 'ACTIVE') != 'INACTIVE'
            LIMIT 1
        `, [village_id, account_id]);
        const alreadyHasMeter = meterRes.rows.length > 0;

        // 3) ดึงคำขอล่าสุด (ถ้ามี)
        const reqRes = await pgPool.query(`
            SELECT * FROM water_service_requests
            WHERE village_id = $1::uuid AND account_id = $2::uuid
              AND request_type = 'NEW_METER'
            ORDER BY created_at DESC LIMIT 1
        `, [village_id, account_id]);
        const latestRequest = reqRes.rows[0] || null;
        const isInstalled = latestRequest?.status === 'INSTALLED';

        // แสดงเมนูเฉพาะ: มีคณะกรรมการประปา + ยังไม่มีมิเตอร์ + ยังไม่เคยติดตั้งเสร็จ
        const canShowMenu = hasWaterCommittee && !alreadyHasMeter && !isInstalled;

        // 4) ดึงข้อมูลผู้ขอครบทุกอย่าง (รูป, ชื่อ, บ้านเลขที่, พิกัดดาวเทียม, เลขบัตร ปชช.)
        const profileRes = await pgPool.query(`
            SELECT
                ua.account_id, ua.username_phone,
                cm.member_id, cm.first_name, cm.last_name, cm.nickname,
                cm.citizen_id, cm.house_no, cm.latitude, cm.longitude,
                cpm.profile_image,
                v.village_no, v.village_name,
                v.sub_district, v.district, v.province
            FROM user_accounts ua
            LEFT JOIN citizen_members cm ON cm.account_id = ua.account_id
            LEFT JOIN citizen_profiles_media cpm ON cpm.account_id = ua.account_id
            LEFT JOIN villages v ON v.village_id = $2::uuid
            WHERE ua.account_id = $1::uuid
            LIMIT 1
        `, [account_id, village_id]);

        res.json({
            success: true,
            can_show_menu: canShowMenu,
            has_water_committee: hasWaterCommittee,
            already_has_meter: alreadyHasMeter,
            latest_request: latestRequest,
            profile: profileRes.rows[0] || null
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. ประชาชนกดส่งคำขอใช้น้ำใหม่ (หรือขอเปลี่ยนมิเตอร์เสียหาย)
app.post('/api/water/requests', async (req, res) => {
    const { village_id, account_id, member_id, request_type = 'NEW_METER', house_no, latitude, longitude, note } = req.body;
    try {
        const result = await pgPool.query(`
            INSERT INTO water_service_requests
                (village_id, account_id, member_id, request_type, status, house_no, latitude, longitude, note)
            VALUES ($1::uuid, $2::uuid, $3, $4, 'PENDING_QUOTE', $5, $6, $7, $8)
            RETURNING *
        `, [village_id, account_id, member_id || null, request_type, house_no, latitude || null, longitude || null, note || null]);

        res.json({ success: true, message: 'ส่งคำขอเรียบร้อยแล้ว รอคณะกรรมการประปาตอบกลับ', data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. คณะกรรมการประปา: ดึงรายการคำขอทั้งหมด (สำหรับปุ่มลอยในหน้า /water-users)
app.get('/api/water/requests/village/:villageId', async (req, res) => {
    const { villageId } = req.params;
    try {
        const result = await pgPool.query(`
            SELECT r.*, cm.first_name, cm.last_name, ua.username_phone, cpm.profile_image
            FROM water_service_requests r
            LEFT JOIN user_accounts ua ON ua.account_id = r.account_id
            LEFT JOIN citizen_members cm ON cm.account_id = r.account_id
            LEFT JOIN citizen_profiles_media cpm ON cpm.account_id = r.account_id
            WHERE r.village_id = $1::uuid AND r.status != 'INSTALLED' AND r.status != 'CANCELLED'
            ORDER BY r.created_at DESC
        `, [villageId]);

        const newMeterCount = result.rows.filter(r => r.request_type === 'NEW_METER').length;
        const damagedCount = result.rows.filter(r => r.request_type === 'REPLACE_DAMAGED').length;

        res.json({
            success: true,
            counts: { new_meter: newMeterCount, replace_damaged: damagedCount, total: result.rows.length },
            data: result.rows
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 4. คณะกรรมการประปา: ตอบกลับแจ้งค่าติดตั้งมิเตอร์ (ไม่รวมเดินท่อภายใน) + กำหนดวันติดตั้ง
app.put('/api/water/requests/:requestId/quote', async (req, res) => {
    const { requestId } = req.params;
    const { quoted_fee, install_date, committee_note, quoted_by } = req.body;
    try {
        const result = await pgPool.query(`
            UPDATE water_service_requests
            SET quoted_fee = $1, install_date = $2, committee_note = $3,
                quoted_by = $4::uuid, quoted_at = NOW(), status = 'QUOTED', updated_at = NOW()
            WHERE request_id = $5::uuid
            RETURNING *
        `, [Number(quoted_fee), install_date, committee_note || '', quoted_by, requestId]);

        res.json({ success: true, message: 'ส่งใบแจ้งค่าติดตั้งให้ผู้ขอเรียบร้อยแล้ว', data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 5. ประชาชน: เลือกชำระเงิน (ตัด Wallet + ยืนยัน PIN + ออกสลิป หรือ จ่ายเงินสดหน้างาน)
app.post('/api/water/requests/:requestId/pay', async (req, res) => {
    const { requestId } = req.params;
    const { account_id, payment_method, pin } = req.body; // 'WALLET' | 'CASH_ON_SITE'

    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const reqRes = await client.query(`SELECT * FROM water_service_requests WHERE request_id = $1::uuid FOR UPDATE`, [requestId]);
        const reqRow = reqRes.rows[0];
        if (!reqRow) throw new Error('ไม่พบคำขอนี้');

        const slipNo = `WTR-${Date.now().toString().slice(-8)}`;

        if (payment_method === 'WALLET') {
            // ตรวจ PIN 6 หลักด้วยฟังก์ชันเดิมของคุณ
            const pinCheck = await verifyUserPin(client, account_id, pin);
            if (!pinCheck.ok) {
                await client.query('ROLLBACK');
                return res.status(403).json({ success: false, message: `รหัส PIN ไม่ถูกต้อง: ${pinCheck.message}` });
            }

            // ตัดยอด Wallet ของผู้ขอ
            const walletRes = await client.query(`
                UPDATE wallets SET balance = balance - $1, updated_at = NOW()
                WHERE account_id = $2::uuid AND owner_type = 'PERSONAL' AND balance >= $1
                RETURNING wallet_id, balance
            `, [reqRow.quoted_fee, account_id]);

            if (walletRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: 'ยอดเงินในกระเป๋าไม่เพียงพอ' });
            }

            await client.query(`
                UPDATE water_service_requests
                SET payment_method = 'WALLET', payment_status = 'PAID', paid_at = NOW(),
                    slip_no = $1, status = 'PAID_WALLET', updated_at = NOW()
                WHERE request_id = $2::uuid
            `, [slipNo, requestId]);
        } else {
            // เลือกจ่ายเงินสดหน้างาน
            await client.query(`
                UPDATE water_service_requests
                SET payment_method = 'CASH_ON_SITE', payment_status = 'UNPAID',
                    slip_no = $1, status = 'PAY_ON_SITE', updated_at = NOW()
                WHERE request_id = $2::uuid
            `, [slipNo, requestId]);
        }

        await client.query('COMMIT');
        res.json({ success: true, slip_no: slipNo, message: payment_method === 'WALLET' ? 'ชำระเงินผ่าน Wallet สำเร็จ' : 'ยืนยันการชำระเงินสดหน้างานแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 6. คณะกรรมการประปา: ยืนยันติดตั้งเสร็จ -> เพิ่มเข้าทะเบียนผู้ใช้น้ำ + ซ่อนเมนูคำขอถาวร
app.post('/api/water/requests/:requestId/complete', async (req, res) => {
    const { requestId } = req.params;
    const { meter_no, installed_by } = req.body;
    const client = await pgPool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query(`
            UPDATE water_service_requests
            SET status = 'INSTALLED', payment_status = 'PAID', meter_no = $1,
                installed_by = $2::uuid, installed_at = NOW(), updated_at = NOW()
            WHERE request_id = $3::uuid
            RETURNING *
        `, [meter_no, installed_by, requestId]);

        const row = r.rows[0];
        if (row && row.request_type === 'NEW_METER') {
            // เพิ่มผู้ใช้น้ำเข้าตาราง water_users อัตโนมัติ
            await client.query(`
                INSERT INTO water_users (village_id, account_id, house_no, meter_no, latitude, longitude, status)
                VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 'ACTIVE')
            `, [row.village_id, row.account_id, row.house_no, meter_no, row.latitude, row.longitude]);
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'ยืนยันการติดตั้งและเพิ่มเข้าทะเบียนผู้ใช้น้ำเรียบร้อยแล้ว' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});
// ค้นหาลูกบ้านด้วยเลขบัตรประชาชน 13 หลัก (ค้นเฉพาะในหมู่บ้านที่เลือกผ่าน households + household_members)
app.get('/api/public/search-citizen-by-id-card', async (req, res) => {
    const { village_id, citizen_id } = req.query;
    const cleanId = String(citizen_id || '').replace(/\D/g, '');

    if (!village_id || cleanId.length !== 13) {
        return res.status(400).json({ success: false, message: 'กรุณาระบุหมู่บ้านและเลขบัตรประชาชน 13 หลัก' });
    }

    try {
        const result = await pgPool.query(`
            SELECT
                m.member_id,
                m.first_name,
                m.last_name,
                m.nickname,
                COALESCE(h.house_no, '') AS house_no,
                (m.account_id IS NOT NULL) AS already_registered
            FROM household_members m
            INNER JOIN households h ON h.household_id = m.household_id
            WHERE h.village_id = $1::uuid
              AND (
                  m.citizen_id = $2
                  OR regexp_replace(COALESCE(m.citizen_id, ''), '[^0-9]', '', 'g') = $2
              )
            LIMIT 1
        `, [String(village_id).trim(), cleanId]);

        if (result.rows.length === 0) {
            return res.json({ success: true, found: false, data: null });
        }

        res.json({ success: true, found: true, data: result.rows[0] });
    } catch (err) {
        console.error('Search Citizen By ID Card Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API สร้างเสียงพูดภาษาไทย 100% (สำหรับระบบผู้ช่วยเสียง Jarvis หน้าลงทะเบียน)
app.get('/api/public/tts', async (req, res) => {
    const rawText = String(req.query.text || '').trim();
    if (!rawText) return res.status(400).send('Missing text');

    // แปลงคำภาษาอังกฤษที่พบบ่อยให้เป็นคำอ่านภาษาไทยทั้งหมด
    const thaiText = rawText
        .replace(/\bAI\b/gi, 'เอไอ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 600);

    // ตัดข้อความเป็นท่อนละไม่เกิน 170 ตัวอักษร เพื่อไม่ให้เกินลิมิตของ TTS
    const chunks = [];
    let current = '';
    for (const word of thaiText.split(' ')) {
        if ((current + ' ' + word).trim().length > 170) {
            if (current.trim()) chunks.push(current.trim());
            current = word;
        } else {
            current = (current + ' ' + word).trim();
        }
    }
    if (current.trim()) chunks.push(current.trim());

    try {
        const buffers = [];
        for (const chunk of chunks) {
            const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=th&client=tw-ob`;
            const response = await fetch(ttsUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                }
            });
            if (!response.ok) throw new Error(`TTS HTTP ${response.status}`);
            const arrayBuffer = await response.arrayBuffer();
            buffers.push(Buffer.from(arrayBuffer));
        }

        const mergedAudio = Buffer.concat(buffers);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(mergedAudio);
    } catch (err) {
        console.error('TTS Error:', err);
        res.status(500).json({ success: false, message: 'สร้างเสียงไม่สำเร็จ' });
    }
});

// =========================================================================
// 🎙️ API หน้าต้อนรับ (Welcome Slides + Popup) และสคริปต์เสียง AI Cyrus
// =========================================================================

// 1. หน้าบ้านดึงข้อมูลหน้าต้อนรับทั้งหมดในครั้งเดียว (Slides + Popup ที่เปิดใช้งานและอยู่ในช่วงเวลา)
app.get('/api/public/welcome-config', async (req, res) => {
    try {
        const [slidesRes, popupRes] = await Promise.all([
            pgPool.query(`
                SELECT slide_id, campaign_code, title, subtitle, speech_text, image_url, duration_sec, display_order
                FROM sys_welcome_slides
                WHERE is_active = true
                  AND (start_date IS NULL OR start_date <= NOW())
                  AND (end_date IS NULL OR end_date >= NOW())
                ORDER BY display_order ASC, slide_id ASC
            `),
            pgPool.query(`
                SELECT popup_id, title, content, speech_text, image_url, action_label, action_url
                FROM sys_welcome_popups
                WHERE is_active = true
                  AND (start_date IS NULL OR start_date <= NOW())
                  AND (end_date IS NULL OR end_date >= NOW())
                ORDER BY popup_id DESC
                LIMIT 1
            `)
        ]);

        res.json({
            success: true,
            slides: slidesRes.rows,
            popup: popupRes.rows[0] || null
        });
    } catch (err) {
        console.error('Get Welcome Config Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});
// =========================================================================
// 🔊 API สคริปต์เสียง AI Cyrus (ดึงตามหน้า + แก้ไขจากหลังบ้าน)
// =========================================================================
app.get('/api/public/cyrus-scripts/:pageCode', async (req, res) => {
    try {
        const pageCode = String(req.params.pageCode || '').trim().toUpperCase();
        const result = await pgPool.query(
            `SELECT script_id, page_code, step_key, step_label, speech_text, speech_rate, is_active
             FROM sys_cyrus_scripts
             WHERE page_code = $1 AND COALESCE(is_active, true) = true
             ORDER BY script_id ASC`,
            [pageCode]
        );
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Cyrus Scripts Error:', err);
        res.status(500).json({ success: false, message: err.message, data: [] });
    }
});

app.put('/api/admin/cyrus-scripts/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { speech_text, speech_rate } = req.body;
        const result = await pgPool.query(
            `UPDATE sys_cyrus_scripts
             SET speech_text = $1,
                 speech_rate = COALESCE($2, speech_rate),
                 updated_at = NOW()
             WHERE script_id = $3
             RETURNING *`,
            [String(speech_text || '').trim(), speech_rate ? Number(speech_rate) : 1.1, id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'ไม่พบสคริปต์นี้' });
        }
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Update Cyrus Script Error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. หลังบ้าน (banrao_emp): ดึงข้อมูลจัดการทั้งหมด (Slides + Popups + Cyrus Scripts)
app.get('/api/admin/welcome-cms/overview', async (req, res) => {
    try {
        const [slidesRes, popupsRes, scriptsRes] = await Promise.all([
            pgPool.query(`SELECT * FROM sys_welcome_slides ORDER BY display_order ASC, slide_id ASC`),
            pgPool.query(`SELECT * FROM sys_welcome_popups ORDER BY popup_id DESC`),
            pgPool.query(`SELECT * FROM sys_cyrus_scripts ORDER BY page_code ASC, script_id ASC`)
        ]);
        res.json({
            success: true,
            slides: slidesRes.rows,
            popups: popupsRes.rows,
            scripts: scriptsRes.rows
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 4. หลังบ้าน: เพิ่ม / แก้ไข / ลบ สไลด์หน้าต้อนรับ
app.post('/api/admin/welcome-slides', async (req, res) => {
    const { campaign_code, title, subtitle, speech_text, image_url, duration_sec, display_order, is_active, start_date, end_date } = req.body;
    if (!title || !speech_text) return res.status(400).json({ success: false, message: 'กรุณาระบุหัวข้อและคำพูดของ AI Cyrus' });
    try {
        const result = await pgPool.query(`
            INSERT INTO sys_welcome_slides (campaign_code, title, subtitle, speech_text, image_url, duration_sec, display_order, is_active, start_date, end_date)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *
        `, [
            campaign_code || 'DEFAULT', title.trim(), subtitle || '', speech_text.trim(),
            image_url || '', Number(duration_sec) || 8, Number(display_order) || 1,
            is_active !== false, start_date || null, end_date || null
        ]);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/welcome-slides/:id', async (req, res) => {
    const { campaign_code, title, subtitle, speech_text, image_url, duration_sec, display_order, is_active, start_date, end_date } = req.body;
    try {
        const result = await pgPool.query(`
            UPDATE sys_welcome_slides
            SET campaign_code = $1, title = $2, subtitle = $3, speech_text = $4,
                image_url = $5, duration_sec = $6, display_order = $7,
                is_active = $8, start_date = $9, end_date = $10, updated_at = NOW()
            WHERE slide_id = $11 RETURNING *
        `, [
            campaign_code || 'DEFAULT', title.trim(), subtitle || '', speech_text.trim(),
            image_url || '', Number(duration_sec) || 8, Number(display_order) || 1,
            is_active !== false, start_date || null, end_date || null, req.params.id
        ]);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.delete('/api/admin/welcome-slides/:id', async (req, res) => {
    try {
        await pgPool.query(`DELETE FROM sys_welcome_slides WHERE slide_id = $1`, [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 5. หลังบ้าน: เพิ่ม / แก้ไข / ลบ Popup ข่าวสาร
app.post('/api/admin/welcome-popups', async (req, res) => {
    const { title, content, speech_text, image_url, action_label, action_url, is_active, start_date, end_date } = req.body;
    if (!title || !speech_text) return res.status(400).json({ success: false, message: 'กรุณาระบุหัวข้อและคำพูดของ Popup' });
    try {
        const result = await pgPool.query(`
            INSERT INTO sys_welcome_popups (title, content, speech_text, image_url, action_label, action_url, is_active, start_date, end_date)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *
        `, [
            title.trim(), content || '', speech_text.trim(), image_url || '',
            action_label || 'ดูข่าวสารเพิ่มเติม', action_url || '/shop',
            is_active !== false, start_date || null, end_date || null
        ]);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.put('/api/admin/welcome-popups/:id', async (req, res) => {
    const { title, content, speech_text, image_url, action_label, action_url, is_active, start_date, end_date } = req.body;
    try {
        const result = await pgPool.query(`
            UPDATE sys_welcome_popups
            SET title = $1, content = $2, speech_text = $3, image_url = $4,
                action_label = $5, action_url = $6, is_active = $7,
                start_date = $8, end_date = $9, updated_at = NOW()
            WHERE popup_id = $10 RETURNING *
        `, [
            title.trim(), content || '', speech_text.trim(), image_url || '',
            action_label || 'ดูข่าวสารเพิ่มเติม', action_url || '/shop',
            is_active !== false, start_date || null, end_date || null, req.params.id
        ]);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.delete('/api/admin/welcome-popups/:id', async (req, res) => {
    try {
        await pgPool.query(`DELETE FROM sys_welcome_popups WHERE popup_id = $1`, [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 6. หลังบ้าน: แก้ไขสคริปต์คำพูด AI Cyrus
app.put('/api/admin/cyrus-scripts/:id', async (req, res) => {
    const { speech_text, speech_rate, is_active } = req.body;
    try {
        const result = await pgPool.query(`
            UPDATE sys_cyrus_scripts
            SET speech_text = $1, speech_rate = $2, is_active = $3, updated_at = NOW()
            WHERE script_id = $4 RETURNING *
        `, [String(speech_text || '').trim(), Number(speech_rate) || 1.10, is_active !== false, req.params.id]);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

const createChatRouter = require('./routes/chatRoutes');
app.use('/api/chat', createChatRouter(pgPool));


const affiliateShopRoutes = require("./routes/affiliateShopRoutes");
app.use("/api", affiliateShopRoutes);

const settlementAccountingRoutes = require("./routes/settlementAccountingRoutes");
app.use("/api", settlementAccountingRoutes);


const shipperSubscriptionRoutes = require("./routes/shipperSubscriptionRoutes");
app.use("/api", shipperSubscriptionRoutes);

const shipperRoutes = require("./routes/shipperRoutes");
app.use("/api", shipperRoutes);

app.set("pool", pgPool);
app.set("pgPool", pgPool);

const deliveryWorkflowRoutes = require('./routes/deliveryWorkflowRoutes');
app.use('/api', deliveryWorkflowRoutes);
deliveryWorkflowRoutes.startDeliveryAutomationWorker(pgPool);

const createPopulationVoiceRoutes = require("./populationVoiceRoutes");
app.use("/api", createPopulationVoiceRoutes(pgPool));

const createCyrusCoreRoutes = require("./routes/cyrusCoreRoutes");
app.use("/api", createCyrusCoreRoutes(pgPool));

const createMerchantVoiceStudioRoutes = require("./routes/merchantVoiceStudioRoutes");
app.use("/api", createMerchantVoiceStudioRoutes(pgPool));

const createAdminShopCategoryRoutes = require("./routes/adminShopCategoryRoutes");
app.use(createAdminShopCategoryRoutes(pgPool));

// ==========================================
// ระบบล็อกอิน 1 เครื่องหลัก (มือถือ) + QR เครื่องรอง + แจ้งเตือนความปลอดภัย
// ==========================================
const buildBanraoUserPayload = async (accountId, appCode = 'BANRAO_WEB') => {
    const client = await pgPool.connect();
    try {
        await syncExpiredPositions(client);
        const userQuery = await client.query(`
            SELECT
                a.account_id, a.username_phone, a.occupation_id,
                a.is_active, a.household_member_count, a.role,
                COALESCE(a.tier_code, 'CITIZEN_FREE') AS tier_code,
                p.first_name, p.last_name, p.nickname, p.dob, p.gender, p.house_no,
                o.occupation_name,
                (
                    SELECT hcpm.image_url FROM citizen_profiles_media hcpm
                    WHERE hcpm.profile_id = ha.profile_id AND hcpm.is_active = true
                    LIMIT 1
                ) AS headman_image,
                v.village_id, v.village_no, v.village_name, v.headman_lat, v.headman_lng,
                v.headman_account_id,
                v.household_count AS target_household_count,
                v.population_count AS target_population_count,
                (SELECT COUNT(*) FROM households h WHERE h.village_id = v.village_id) AS actual_household_count,
                (SELECT COUNT(*) FROM household_members hm JOIN households hs ON hm.household_id = hs.household_id WHERE hs.village_id = v.village_id) AS actual_population_count,
                hp.first_name AS headman_first_name,
                hp.last_name AS headman_last_name,
                t.tambon_name_th, am.amphure_name_th, pr.province_name_th,
                EXTRACT(YEAR FROM age(CURRENT_DATE, p.dob)) AS age_years,
                EXTRACT(MONTH FROM age(CURRENT_DATE, p.dob)) AS age_months,
                EXTRACT(DAY FROM age(CURRENT_DATE, p.dob)) AS age_days
            FROM user_accounts a
            LEFT JOIN user_profiles p ON a.profile_id = p.profile_id
            LEFT JOIN sys_occupations o ON a.occupation_id = o.occupation_id
            LEFT JOIN villages v ON a.village_id = v.village_id
            LEFT JOIN user_accounts ha ON v.headman_account_id = ha.account_id
            LEFT JOIN user_profiles hp ON ha.profile_id = hp.profile_id
            LEFT JOIN sys_tambons t ON v.tambon_id = t.tambon_id
            LEFT JOIN sys_amphures am ON t.amphure_id = am.amphure_id
            LEFT JOIN sys_provinces pr ON am.province_id = pr.province_id
            WHERE a.account_id = $1::uuid
            LIMIT 1
        `, [accountId]);

        if (userQuery.rows.length === 0) return { account_id: accountId };
        const user = userQuery.rows[0];
        const secCheck = await resolveUserSecurityContext(client, user.account_id);
        const sec = secCheck.context || {};

        let occupationPermissions = [];
        if (user.occupation_id) {
            const permQuery = await client.query(`
                SELECT sp.permission_code
                FROM occupation_permissions op
                JOIN sys_permissions sp ON op.permission_id = sp.permission_id
                WHERE op.occupation_id = $1
            `, [user.occupation_id]).catch(() => ({ rows: [] }));
            occupationPermissions = permQuery.rows.map((r) => r.permission_code);
        }

        const primaryPos = (sec.positions || [])[0] || null;
        const daysTh = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
        const birthDate = user.dob ? new Date(user.dob) : null;
        const isDummyDate = birthDate && birthDate.getFullYear() === 1900;
        const dayNameTh = (birthDate && !isDummyDate) ? daysTh[birthDate.getDay()] : '-';
        const genderTh = user.gender === 'MALE' ? 'ชาย' : (user.gender === 'FEMALE' ? 'หญิง' : '-');

        return {
            id: user.account_id,
            account_id: user.account_id,
            username: user.username_phone,
            username_phone: user.username_phone,
            firstName: user.first_name,
            lastName: user.last_name,
            full_name: sec.full_name,
            nickname: user.nickname,
            occupation: user.occupation_name,
            permissions: occupationPermissions,
            role: sec.role,
            tier_code: sec.tier_code,
            village_id: sec.village_id,
            village_no: user.village_no,
            villageName: user.village_name,
            village_full_address: sec.village_full_address,
            headmanName: user.headman_first_name ? `${user.headman_first_name} ${user.headman_last_name}` : null,
            tambonName: user.tambon_name_th,
            amphureName: user.amphure_name_th,
            provinceName: user.province_name_th,
            gender: genderTh,
            birthDayName: dayNameTh,
            age_years: isDummyDate ? '-' : (user.age_years || 0),
            age_months: isDummyDate ? '-' : (user.age_months || 0),
            age_days: isDummyDate ? '-' : (user.age_days || 0),
            house_no: sec.house_no || '-',
            household_member_count: user.household_member_count || 0,
            target_household_count: user.target_household_count || 0,
            target_population_count: user.target_population_count || 0,
            actual_household_count: user.actual_household_count || 0,
            actual_population_count: user.actual_population_count || 0,
            userImage: sec.user_image,
            headmanImage: user.headman_account_id ? (user.headman_image || '/profile-img.jpg') : '/profile-img.jpg',
            app_code: appCode,
            isSuperAdmin: sec.is_super_admin,
            is_super_admin: sec.is_super_admin,
            is_headman: sec.is_headman,
            position_id: primaryPos?.position_id || null,
            position_name: sec.display_position_name,
            role_templates: sec.role_templates,
            positions: sec.positions,
            referrer: sec.referrer,
            security_permissions: sec.permissions
        };
    } catch (err) {
        console.error('buildBanraoUserPayload error:', err.message);
        return { account_id: accountId };
    } finally {
        client.release();
    }
};

const signBanraoSessionJwt = (user, sessionToken) => jwt.sign(
    {
        account_id: user.account_id,
        app_code: user.app_code || 'BANRAO_WEB',
        is_super_admin: user.is_super_admin || false,
        is_headman: user.is_headman || false,
        village_id: user.village_id || null,
        tier_code: user.tier_code || 'CITIZEN_FREE',
        role_templates: user.role_templates || [],
        position_id: user.position_id || null,
        sid: sessionToken
    },
    BANRAO_JWT_SECRET
);

app.use('/api/device-auth', createDeviceAuthRouter(pgPool, {
    requireAuth: createDeviceSessionAuth(pgPool, BANRAO_JWT_SECRET),
    getUserByAccountId: (accountId) => buildBanraoUserPayload(accountId, 'BANRAO_WEB'),
    signSessionJwt: signBanraoSessionJwt
}));


app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
});