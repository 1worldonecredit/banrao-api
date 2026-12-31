const express = require('express');
const crypto = require('crypto');

// กุญแจเข้ารหัส AES-256-GCM (ตั้งค่า CHAT_SECRET_KEY ใน Railway Variables ได้)
const ENC_KEY = crypto
    .createHash('sha256')
    .update(process.env.CHAT_SECRET_KEY || 'banrao-super-secure-chat-key-2026')
    .digest();

function encryptText(plainText) {
    const str = String(plainText || '');
    if (!str) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptText(storedText) {
    const str = String(storedText || '');
    if (!str.startsWith('enc:v1:')) return str; // รองรับข้อความเก่าที่ยังไม่เข้ารหัส
    try {
        const [, , ivHex, tagHex, dataHex] = str.split(':');
        const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(ivHex, 'hex'));
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
        return decrypted.toString('utf8');
    } catch {
        return '[ข้อความเข้ารหัส]';
    }
}

module.exports = function createChatRouter(pgPool) {
    const router = express.Router();

    // สร้าง/อัปเกรดตารางอัตโนมัติ (ปลอดภัย ไม่กระทบข้อมูลเดิม)
    const ensureSecureSchema = async () => {
        await pgPool.query(`
            CREATE TABLE IF NOT EXISTS chat_friends (
                friendship_id SERIAL PRIMARY KEY,
                requester_id TEXT NOT NULL,
                addressee_id TEXT NOT NULL,
                status VARCHAR(20) DEFAULT 'PENDING', -- PENDING | ACCEPTED | BLOCKED
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(requester_id, addressee_id)
            );
            CREATE TABLE IF NOT EXISTS chat_stickers (
                sticker_id SERIAL PRIMARY KEY,
                pack_name VARCHAR(100) DEFAULT 'บ้านเรา',
                title VARCHAR(100) NOT NULL,
                image_url TEXT NOT NULL,
                sort_order INT DEFAULT 0,
                is_active BOOLEAN DEFAULT true,
                created_at TIMESTAMP DEFAULT NOW()
            );
            ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS display_mode VARCHAR(20) DEFAULT 'NORMAL';
            ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
            ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS deleted_for JSONB DEFAULT '[]'::jsonb;
        `);
    };
    ensureSecureSchema().catch((err) => console.error('Chat Schema Error:', err));

    // เช็กสถานะเพื่อนระหว่าง 2 บัญชี
    async function getFriendStatus(idA, idB) {
        const res = await pgPool.query(
            `SELECT * FROM chat_friends
             WHERE (requester_id = $1 AND addressee_id = $2)
                OR (requester_id = $2 AND addressee_id = $1)
             LIMIT 1`,
            [String(idA), String(idB)]
        );
        return res.rows[0] || null;
    }

    // =========================================================================
    // A. ระบบเพื่อน (ต้องเป็นเพื่อนก่อนถึงจะแชทเดี่ยว/โทรหากันได้)
    // =========================================================================
    router.post('/friends/request', async (req, res) => {
        const { my_account_id, target_account_id } = req.body;
        if (!my_account_id || !target_account_id || String(my_account_id) === String(target_account_id)) {
            return res.status(400).json({ success: false, message: 'ข้อมูลบัญชีไม่ถูกต้อง' });
        }
        try {
           
        const existing = await getFriendStatus(my_account_id, target_account_id);
            if (existing) {
                if (existing.status === 'ACCEPTED') {
                    return res.json({ success: true, status: 'ACCEPTED', message: 'เป็นเพื่อนกันอยู่แล้ว' });
                }
                if (existing.status === 'PENDING') {
                    // ถ้าอีกฝ่ายเป็นคนส่งคำขอมาหาเราอยู่แล้ว -> ยอมรับเป็นเพื่อนกันทันที
                    if (String(existing.addressee_id) === String(my_account_id)) {
                        await pgPool.query(
                            `UPDATE chat_friends SET status = 'ACCEPTED', updated_at = NOW() WHERE friendship_id = $1`,
                            [existing.friendship_id]
                        );
                        return res.json({ success: true, status: 'ACCEPTED', message: 'ยอมรับเป็นเพื่อนเรียบร้อยแล้ว' });
                    }
                    return res.json({ success: true, status: 'PENDING', message: 'ส่งคำขอเป็นเพื่อนไว้แล้ว รออีกฝ่ายตอบรับ' });
                }
            }

            await pgPool.query(
                `INSERT INTO chat_friends (requester_id, addressee_id, status)
                 VALUES ($1, $2, 'PENDING')
                 ON CONFLICT (requester_id, addressee_id) DO UPDATE SET status = 'PENDING', updated_at = NOW()`,
                [String(my_account_id), String(target_account_id)]
            );
            res.json({ success: true, status: 'PENDING', message: 'ส่งคำขอเป็นเพื่อนเรียบร้อยแล้ว' });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });
    router.post('/friends/respond', async (req, res) => {
        const { my_account_id, requester_id, action } = req.body; // action: 'ACCEPT' | 'REJECT' | 'BLOCK'
        try {
            if (action === 'ACCEPT') {
                await pgPool.query(
                    `UPDATE chat_friends SET status = 'ACCEPTED', updated_at = NOW()
                     WHERE requester_id = $1 AND addressee_id = $2`,
                    [String(requester_id), String(my_account_id)]
                );
                return res.json({ success: true, status: 'ACCEPTED', message: 'ยอมรับเป็นเพื่อนแล้ว' });
            }
            if (action === 'BLOCK') {
                await pgPool.query(
                    `UPDATE chat_friends SET status = 'BLOCKED', updated_at = NOW()
                     WHERE requester_id = $1 AND addressee_id = $2`,
                    [String(requester_id), String(my_account_id)]
                );
                return res.json({ success: true, status: 'BLOCKED', message: 'บล็อกผู้ใช้งานนี้เรียบร้อยแล้ว' });
            }
            await pgPool.query(
                `DELETE FROM chat_friends WHERE requester_id = $1 AND addressee_id = $2`,
                [String(requester_id), String(my_account_id)]
            );
            res.json({ success: true, status: 'REJECTED', message: 'ปฏิเสธคำขอแล้ว' });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });


    router.get('/friends/pending', async (req, res) => {
        const { account_id } = req.query;
        if (!account_id) return res.json({ success: true, data: [] });
        try {
            const result = await pgPool.query(
                `SELECT f.friendship_id, f.requester_id, f.created_at,
                        COALESCE(NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''), p.nickname, 'ผู้ใช้งาน') AS full_name,
                        (SELECT cpm.image_url FROM citizen_profiles_media cpm
                         WHERE cpm.profile_id = a.profile_id
                         ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST LIMIT 1) AS avatar_url
                 FROM chat_friends f
                 JOIN user_accounts a ON a.account_id::text = f.requester_id
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 WHERE f.addressee_id = $1 AND f.status = 'PENDING'
                 ORDER BY f.created_at DESC`,
                [String(account_id)]
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // B. สติกเกอร์ (ดึงจากตาราง chat_stickers)
    // =========================================================================
    router.get('/stickers', async (req, res) => {
        try {
            const result = await pgPool.query(
                `SELECT sticker_id, pack_name, title, image_url
                 FROM chat_stickers
                 WHERE is_active = true
                 ORDER BY pack_name ASC, sort_order ASC, sticker_id ASC`
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 1. ซิงก์กรุ๊ปหมู่บ้านอัตโนมัติ (คงเดิม)
    // =========================================================================
    router.post('/sync-village-group', async (req, res) => {
        const { account_id } = req.body;
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });
        try {
            const userRes = await pgPool.query(
                `SELECT a.account_id, a.village_id, v.village_no, v.village_name, v.headman_account_id
                 FROM user_accounts a
                 JOIN villages v ON a.village_id = v.village_id
                 WHERE a.account_id::text = $1 LIMIT 1`,
                [String(account_id)]
            );
            if (userRes.rows.length === 0) return res.json({ success: true, room: null, message: 'ยังไม่ได้สังกัดหมู่บ้าน' });

            const { village_id, village_no, village_name, headman_account_id } = userRes.rows[0];
            const groupName = `หมู่ที่ ${village_no || ''} ${village_name || ''}`.trim();

            const roomRes = await pgPool.query(
                `INSERT INTO chat_rooms (room_type, room_name, village_id, created_by, last_message_text)
                 VALUES ('VILLAGE_OFFICIAL', $1, $2, $3, 'ยินดีต้อนรับสู่กลุ่มประจำหมู่บ้าน')
                 ON CONFLICT (village_id) WHERE room_type = 'VILLAGE_OFFICIAL' AND village_id IS NOT NULL
                 DO UPDATE SET room_name = EXCLUDED.room_name RETURNING *`,
                [groupName, String(village_id), String(headman_account_id || account_id)]
            );
            const room = roomRes.rows[0];

            await pgPool.query(
                `INSERT INTO chat_room_members (room_id, account_id, member_role)
                 SELECT $1, a.account_id::text, CASE WHEN a.account_id::text = $3 THEN 'ADMIN' ELSE 'MEMBER' END
                 FROM user_accounts a WHERE a.village_id::text = $2
                 ON CONFLICT (room_id, account_id) DO UPDATE SET member_role = EXCLUDED.member_role, is_active = true`,
                [room.room_id, String(village_id), String(headman_account_id || '')]
            );
            res.json({ success: true, room });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 2. ดึงรายการห้องแชททั้งหมด
    // =========================================================================
    router.get('/rooms', async (req, res) => {
        const { account_id } = req.query;
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });
        try {
            const result = await pgPool.query(
                `SELECT
                    r.room_id, r.room_type, r.room_name, r.village_id,
                    COALESCE(
                      r.room_avatar,
                      (SELECT vm.image_url FROM village_media vm WHERE vm.village_id::text = r.village_id::text ORDER BY vm.created_at DESC NULLS LAST LIMIT 1)
                    ) AS room_avatar,
                    r.last_message_text, r.last_message_at,
                    m.member_role, m.is_pinned, m.is_muted, m.last_read_at,
                    (SELECT COUNT(*)::int FROM chat_room_members cm WHERE cm.room_id = r.room_id AND cm.is_active = true) AS member_count,
                    (SELECT COUNT(*)::int FROM chat_messages msg
                     WHERE msg.room_id = r.room_id AND msg.is_deleted = false
                       AND NOT (COALESCE(msg.deleted_for, '[]'::jsonb) ? $1)
                       AND msg.sender_account_id <> $1
                       AND msg.created_at > COALESCE(m.last_read_at, '1970-01-01')) AS unread_count,
                    other_acc.account_id AS peer_account_id,
                    COALESCE(NULLIF(TRIM(CONCAT(other_acc.first_name, ' ', other_acc.last_name)), ''), other_acc.nickname, 'ผู้ใช้งาน') AS peer_name,
                    other_acc.avatar_url AS peer_avatar
                 FROM chat_room_members m
                 JOIN chat_rooms r ON r.room_id = m.room_id
                 LEFT JOIN LATERAL (
                    SELECT a.account_id, p.first_name, p.last_name, p.nickname,
                           (SELECT cpm.image_url FROM citizen_profiles_media cpm
                            WHERE cpm.profile_id = a.profile_id
                            ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST LIMIT 1) AS avatar_url
                    FROM chat_room_members om
                    JOIN user_accounts a ON a.account_id::text = om.account_id
                    LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                    WHERE om.room_id = r.room_id AND om.account_id <> $1 AND r.room_type = 'DIRECT'
                    LIMIT 1
                 ) other_acc ON true
                 WHERE m.account_id = $1 AND m.is_active = true AND r.is_active = true
                 ORDER BY (r.room_type = 'VILLAGE_OFFICIAL') DESC, m.is_pinned DESC, r.last_message_at DESC NULLS LAST`,
                [String(account_id)]
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 3. เปิดแชทเดี่ยว (ตรวจสถานะเพื่อนก่อน — ถ้ายังไม่เป็นเพื่อนจะแจ้งกลับ)
    // =========================================================================
    router.post('/direct', async (req, res) => {
        const { my_account_id, target_account_id } = req.body;
        if (!my_account_id || !target_account_id) {
            return res.status(400).json({ success: false, message: 'ระบุบัญชีผู้ใช้งานไม่ครบ' });
        }
        try {
            const friend = await getFriendStatus(my_account_id, target_account_id);
            const friendStatus = friend ? friend.status : 'NONE';

            const peerRes = await pgPool.query(
                `SELECT a.account_id,
                        COALESCE(NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''), p.nickname, 'ผู้ใช้งาน') AS peer_name,
                        (SELECT cpm.image_url FROM citizen_profiles_media cpm
                         WHERE cpm.profile_id = a.profile_id
                         ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST LIMIT 1) AS peer_avatar
                 FROM user_accounts a
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 WHERE a.account_id::text = $1 LIMIT 1`,
                [String(target_account_id)]
            );
            const peer = peerRes.rows[0] || {};

            const existing = await pgPool.query(
                `SELECT r.* FROM chat_rooms r
                 JOIN chat_room_members m1 ON m1.room_id = r.room_id AND m1.account_id = $1
                 JOIN chat_room_members m2 ON m2.room_id = r.room_id AND m2.account_id = $2
                 WHERE r.room_type = 'DIRECT' AND r.is_active = true LIMIT 1`,
                [String(my_account_id), String(target_account_id)]
            );

            let room;
            if (existing.rows.length > 0) {
                room = existing.rows[0];
            } else {
                const newRoom = await pgPool.query(
                    `INSERT INTO chat_rooms (room_type, created_by) VALUES ('DIRECT', $1) RETURNING *`,
                    [String(my_account_id)]
                );
                room = newRoom.rows[0];
                await pgPool.query(
                    `INSERT INTO chat_room_members (room_id, account_id, member_role)
                     VALUES ($1, $2, 'MEMBER'), ($1, $3, 'MEMBER') ON CONFLICT DO NOTHING`,
                    [room.room_id, String(my_account_id), String(target_account_id)]
                );
            }

            res.json({
                success: true,
                friend_status: friendStatus,
                room: {
                    ...room,
                    friend_status: friendStatus,
                    peer_account_id: peer.account_id || target_account_id,
                    peer_name: peer.peer_name || 'ผู้ใช้งาน',
                    peer_avatar: peer.peer_avatar || null
                }
            });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 4. ดึงข้อความในห้องแชท (ถอดรหัส AES-256-GCM + กรองข้อความที่ผู้ใช้ลบออก)
    // =========================================================================
    router.get('/rooms/:roomId/messages', async (req, res) => {
        const { roomId } = req.params;
        const { account_id, after_id = 0, limit = 80 } = req.query;
        try {
            const afterNum = Number(after_id) || 0;
            const result = await pgPool.query(
                `SELECT
                    msg.message_id, msg.room_id, msg.sender_account_id, msg.message_type,
                    msg.content, msg.media_urls, msg.display_mode, msg.metadata, msg.reply_to_id, msg.created_at,
                    COALESCE(NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''), p.nickname, 'สมาชิก') AS sender_name,
                    (SELECT cpm.image_url FROM citizen_profiles_media cpm
                     WHERE cpm.profile_id = a.profile_id
                     ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST LIMIT 1) AS sender_avatar
                 FROM chat_messages msg
                 LEFT JOIN user_accounts a ON a.account_id::text = msg.sender_account_id
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 WHERE msg.room_id = $1
                   AND msg.is_deleted = false
                   AND NOT (COALESCE(msg.deleted_for, '[]'::jsonb) ? $4)
                   AND msg.message_id > $2
                 ORDER BY msg.created_at ASC
                 LIMIT $3`,
                [roomId, afterNum, Math.min(Number(limit) || 80, 200), String(account_id || '')]
            );

            // ถอดรหัสข้อความก่อนส่งกลับให้สมาชิกในห้อง
            const rows = result.rows.map((r) => ({
                ...r,
                content: decryptText(r.content),
                display_mode: r.display_mode || 'NORMAL',
                metadata: r.metadata || {}
            }));

            if (account_id) {
                await pgPool.query(
                    `UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = $1 AND account_id = $2`,
                    [roomId, String(account_id)]
                );
            }

            const readRes = await pgPool.query(
                `SELECT MAX(last_read_at) AS max_other_read_at
                 FROM chat_room_members
                 WHERE room_id = $1 AND account_id <> $2 AND is_active = true`,
                [roomId, String(account_id || '')]
            );

                       // เช็กสถานะเพื่อนสำหรับห้อง DIRECT เพื่อให้หน้าแชทโชว์แถบ "คำขอเป็นเพื่อนใหม่" ได้ทันที
            let friend_status = 'ACCEPTED';
            let friend_requester_id = null;
            const roomInfo = await pgPool.query(`SELECT room_type FROM chat_rooms WHERE room_id = $1`, [roomId]);
            if (roomInfo.rows[0]?.room_type === 'DIRECT' && account_id) {
                const peerRes = await pgPool.query(
                    `SELECT account_id FROM chat_room_members WHERE room_id = $1 AND account_id <> $2 LIMIT 1`,
                    [roomId, String(account_id)]
                );
                const peerId = peerRes.rows[0]?.account_id;
                if (peerId) {
                    const fr = await getFriendStatus(account_id, peerId);
                    friend_status = fr ? fr.status : 'NONE';
                    friend_requester_id = fr ? String(fr.requester_id) : null;
                }
            }

            res.json({
                success: true,
                data: rows,
                max_other_read_at: readRes.rows[0]?.max_other_read_at || null,
                friend_status,
                friend_requester_id
            });

        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 5. ส่งข้อความ (เข้ารหัส AES-256-GCM ทุกข้อความ + ตรวจสิทธิ์เพื่อนในแชทเดี่ยว)
    // =========================================================================
    router.post('/rooms/:roomId/messages', async (req, res) => {
        const { roomId } = req.params;
        const {
            sender_account_id,
            message_type = 'TEXT',
            content = '',
            media_urls = [],
            display_mode = 'NORMAL', // NORMAL | SECRET
            metadata = {}
        } = req.body;

        if (!sender_account_id) return res.status(400).json({ success: false, message: 'Missing sender_account_id' });
        const safeUrls = Array.isArray(media_urls) ? media_urls.slice(0, 20) : [];
        const safeMode = display_mode === 'SECRET' ? 'SECRET' : 'NORMAL';

        try {
            // ตรวจว่าเป็นห้อง DIRECT หรือไม่ -> ถ้าใช่ต้องเป็นเพื่อนกันก่อน
            const roomCheck = await pgPool.query(`SELECT room_type FROM chat_rooms WHERE room_id = $1`, [roomId]);
            if (roomCheck.rows[0]?.room_type === 'DIRECT') {
                const peerRes = await pgPool.query(
                    `SELECT account_id FROM chat_room_members WHERE room_id = $1 AND account_id <> $2 LIMIT 1`,
                    [roomId, String(sender_account_id)]
                );
                const peerId = peerRes.rows[0]?.account_id;
                if (peerId) {
                    const friend = await getFriendStatus(sender_account_id, peerId);
                    if (!friend || friend.status !== 'ACCEPTED') {
                        return res.status(403).json({
                            success: false,
                            require_friend: true,
                            message: 'ต้องเพิ่มเพื่อนและรออีกฝ่ายตอบรับก่อน จึงจะส่งข้อความหรือโทรหากันได้'
                        });
                    }
                }
            }

            const encryptedContent = encryptText(content);

            const insertRes = await pgPool.query(
                `INSERT INTO chat_messages (room_id, sender_account_id, message_type, content, media_urls, display_mode, metadata)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb)
                 RETURNING *`,
                [roomId, String(sender_account_id), message_type, encryptedContent, JSON.stringify(safeUrls), safeMode, JSON.stringify(metadata || {})]
            );

            // ไม่โชว์เนื้อหาจริงในแถบพรีวิวถ้าเป็นโหมด SECRET
            let previewText = safeMode === 'SECRET' ? '🔒 ข้อความเข้ารหัสลับ' : String(content || '').trim();
            if (!previewText || safeMode !== 'SECRET') {
                if (message_type === 'IMAGE_GROUP') previewText = `📷 ส่งรูปภาพ ${safeUrls.length} รูป`;
                else if (message_type === 'VIDEO') previewText = '🎥 ส่งวิดีโอ';
                else if (message_type === 'FILE') previewText = `📎 ส่งไฟล์ ${metadata?.file_name || ''}`.trim();
                else if (message_type === 'LOCATION') previewText = metadata?.is_live ? '📍 แชร์ตำแหน่งเรียลไทม์' : '📍 ส่งตำแหน่งที่ตั้ง';
                else if (message_type === 'STICKER') previewText = '😊 ส่งสติกเกอร์';
                else if (message_type === 'TRANSFER') previewText = `💸 โอนเงิน ${Number(metadata?.amount || 0).toLocaleString()} บาท`;
            }

            await pgPool.query(
                `UPDATE chat_rooms SET last_message_text = $1, last_message_at = NOW() WHERE room_id = $2`,
                [previewText.slice(0, 120), roomId]
            );
            await pgPool.query(
                `UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = $1 AND account_id = $2`,
                [roomId, String(sender_account_id)]
            );

            const saved = insertRes.rows[0];
            res.json({
                success: true,
                data: { ...saved, content: String(content || '') }
            });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 5.5 ลบข้อความ (ลบเฉพาะฝั่งตัวเอง หรือ ยกเลิกข้อความสำหรับทุกคนถ้าเป็นผู้ส่ง)
    // =========================================================================
    router.delete('/rooms/:roomId/messages/:messageId', async (req, res) => {
        const { messageId } = req.params;
        const { account_id, mode = 'ME' } = req.query; // mode: 'ME' | 'EVERYONE'
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });
        try {
            if (mode === 'EVERYONE') {
                await pgPool.query(
                    `UPDATE chat_messages SET is_deleted = true
                     WHERE message_id = $1 AND sender_account_id = $2`,
                    [messageId, String(account_id)]
                );
            } else {
                await pgPool.query(
                    `UPDATE chat_messages
                     SET deleted_for = COALESCE(deleted_for, '[]'::jsonb) || to_jsonb($2::text)
                     WHERE message_id = $1`,
                    [messageId, String(account_id)]
                );
            }
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 6. ค้นหาเพื่อนด้วยเบอร์โทร หรือ QR Code (คงเดิม)
    // =========================================================================
    router.post('/find-user', async (req, res) => {
        const { keyword, my_account_id } = req.body;
        if (!keyword) return res.status(400).json({ success: false, message: 'กรุณาระบุเบอร์โทรหรือสแกน QR' });
        try {
            const raw = String(keyword).trim();
            const isQr = raw.startsWith('BANRAO_USER:');
            const searchVal = isQr ? raw.replace('BANRAO_USER:', '').trim() : raw.replace(/[^0-9]/g, '');

            const result = await pgPool.query(
                `SELECT a.account_id, a.username_phone,
                        COALESCE(NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''), p.nickname, 'ผู้ใช้งาน') AS full_name,
                        v.village_name, v.village_no,
                        (SELECT cpm.image_url FROM citizen_profiles_media cpm
                         WHERE cpm.profile_id = a.profile_id
                         ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST LIMIT 1) AS avatar_url
                 FROM user_accounts a
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 LEFT JOIN villages v ON v.village_id = a.village_id
                 WHERE a.account_id::text <> $1
                   AND (${isQr ? 'a.account_id::text = $2' : 'a.username_phone = $2'})
                 LIMIT 1`,
                [String(my_account_id || ''), searchVal]
            );
            if (result.rows.length === 0) return res.json({ success: false, message: 'ไม่พบผู้ใช้งานนี้ในระบบ' });
            res.json({ success: true, user: result.rows[0] });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // =========================================================================
    // 7. ดึงรายชื่อสมาชิกทั้งหมดในหมู่บ้านเดียวกัน (คงเดิม)
    // =========================================================================
    router.get('/village-members', async (req, res) => {
        const { account_id } = req.query;
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });
        try {
            const result = await pgPool.query(
                `SELECT
                    a.account_id,
                    COALESCE(NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''), p.nickname, 'สมาชิก') AS full_name,
                    p.house_no,
                    (v.headman_account_id::text = a.account_id::text) AS is_headman,
                    (SELECT cpm.image_url FROM citizen_profiles_media cpm
                     WHERE cpm.profile_id = a.profile_id
                     ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST LIMIT 1) AS avatar_url
                 FROM user_accounts a
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 LEFT JOIN villages v ON v.village_id = a.village_id
                 WHERE a.village_id = (SELECT village_id FROM user_accounts WHERE account_id::text = $1 LIMIT 1)
                   AND a.village_id IS NOT NULL
                   AND a.account_id::text <> $1
                 ORDER BY (v.headman_account_id::text = a.account_id::text) DESC, p.first_name ASC NULLS LAST`,
                [String(account_id)]
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

        // ================= ระบบสัญญาณโทรเสียง / Video Call (WebRTC Signaling) =================
    const callSignals = new Map(); // key: account_id -> array of signals

    router.post('/call/signal', (req, res) => {
        const { to_account_id, from_account_id, from_name, room_id, call_type, type, payload } = req.body;
        if (!to_account_id || !type) return res.status(400).json({ success: false });
        const key = String(to_account_id);
        if (!callSignals.has(key)) callSignals.set(key, []);
        callSignals.get(key).push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            from_account_id: String(from_account_id || ''),
            from_name: from_name || 'ผู้ใช้งาน',
            room_id,
            call_type: call_type || 'VOICE', // VOICE | VIDEO
            type, // OFFER | ANSWER | ICE | HANGUP | REJECT
            payload: payload || null,
            created_at: Date.now()
        });
        res.json({ success: true });
    });

    router.get('/call/signal', (req, res) => {
        const key = String(req.query.account_id || '');
        const list = callSignals.get(key) || [];
        callSignals.set(key, []); // ดึงแล้วล้างคิวทันที
        res.json({ success: true, signals: list });
    });


    return router;
};
