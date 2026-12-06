const express = require('express');

module.exports = function createChatRouter(pgPool) {
    const router = express.Router();

    // 1. ซิงก์กรุ๊ปหมู่บ้านอัตโนมัติ (สร้างกรุ๊ปชื่อหมู่บ้าน + ตั้งผู้ใหญ่บ้านเป็น ADMIN + ดึงลูกบ้านทุกคนเข้ากรุ๊ป)
    router.post('/sync-village-group', async (req, res) => {
        const { account_id } = req.body;
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });

        try {
            // ดึงข้อมูลหมู่บ้านของผู้ใช้คนนี้
            const userRes = await pgPool.query(
                `SELECT a.account_id, a.village_id, v.village_no, v.village_name, v.headman_account_id
                 FROM accounts a
                 JOIN villages v ON a.village_id = v.village_id
                 WHERE a.account_id::text = $1
                 LIMIT 1`,
                [String(account_id)]
            );

            if (userRes.rows.length === 0) {
                return res.json({ success: true, room: null, message: 'ยังไม่ได้สังกัดหมู่บ้าน' });
            }

            const { village_id, village_no, village_name, headman_account_id } = userRes.rows[0];
            const groupName = `หมู่ที่ ${village_no || ''} ${village_name || ''}`.trim();

            // สร้างหรืออัปเดตชื่อกรุ๊ปประจำหมู่บ้าน
            const roomRes = await pgPool.query(
                `INSERT INTO chat_rooms (room_type, room_name, village_id, created_by, last_message_text)
                 VALUES ('VILLAGE_OFFICIAL', $1, $2, $3, 'ยินดีต้อนรับสู่กลุ่มประจำหมู่บ้าน')
                 ON CONFLICT (village_id) WHERE room_type = 'VILLAGE_OFFICIAL' AND village_id IS NOT NULL
                 DO UPDATE SET room_name = EXCLUDED.room_name
                 RETURNING *`,
                [groupName, String(village_id), String(headman_account_id || account_id)]
            );
            const room = roomRes.rows[0];

            // ดึงประชาชนทุกคนในหมู่บ้านนี้เข้ากรุ๊ปอัตโนมัติ (ผู้ใหญ่บ้านได้สิทธิ์ ADMIN)
            await pgPool.query(
                `INSERT INTO chat_room_members (room_id, account_id, member_role)
                 SELECT $1, a.account_id::text,
                        CASE WHEN a.account_id::text = $3 THEN 'ADMIN' ELSE 'MEMBER' END
                 FROM accounts a
                 WHERE a.village_id::text = $2
                 ON CONFLICT (room_id, account_id) DO UPDATE
                 SET member_role = EXCLUDED.member_role, is_active = true`,
                [room.room_id, String(village_id), String(headman_account_id || '')]
            );

            res.json({ success: true, room });
        } catch (err) {
            console.error('Sync Village Group Error:', err);
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 2. ดึงรายการห้องแชททั้งหมดของผู้ใช้ (พร้อมจำนวนข้อความยังไม่อ่าน + โปรไฟล์คู่สนทนา)
    router.get('/rooms', async (req, res) => {
        const { account_id } = req.query;
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });

        try {
            const result = await pgPool.query(
                `SELECT
                    r.room_id, r.room_type, r.room_name, r.room_avatar, r.village_id,
                    r.last_message_text, r.last_message_at,
                    m.member_role, m.is_pinned, m.is_muted, m.last_read_at,
                    (SELECT COUNT(*)::int FROM chat_room_members cm WHERE cm.room_id = r.room_id AND cm.is_active = true) AS member_count,
                    (SELECT COUNT(*)::int FROM chat_messages msg
                     WHERE msg.room_id = r.room_id AND msg.is_deleted = false
                       AND msg.sender_account_id <> $1
                       AND msg.created_at > COALESCE(m.last_read_at, '1970-01-01')) AS unread_count,
                    other_acc.account_id AS peer_account_id,
                    CONCAT(other_acc.first_name, ' ', other_acc.last_name) AS peer_name,
                    other_acc.profile_image AS peer_avatar
                 FROM chat_room_members m
                 JOIN chat_rooms r ON r.room_id = m.room_id
                 LEFT JOIN LATERAL (
                    SELECT a.account_id, a.first_name, a.last_name, a.profile_image
                    FROM chat_room_members om
                    JOIN accounts a ON a.account_id::text = om.account_id
                    WHERE om.room_id = r.room_id AND om.account_id <> $1 AND r.room_type = 'DIRECT'
                    LIMIT 1
                 ) other_acc ON true
                 WHERE m.account_id = $1 AND m.is_active = true AND r.is_active = true
                 ORDER BY (r.room_type = 'VILLAGE_OFFICIAL') DESC, m.is_pinned DESC, r.last_message_at DESC NULLS LAST`,
                [String(account_id)]
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            console.error('Get Chat Rooms Error:', err);
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 3. เปิดแชทเดี่ยว 1-ต่อ-1 (ถ้ามีห้องเดิมอยู่แล้วคืนห้องเดิม)
    router.post('/direct', async (req, res) => {
        const { my_account_id, target_account_id } = req.body;
        if (!my_account_id || !target_account_id) {
            return res.status(400).json({ success: false, message: 'ระบุบัญชีผู้ใช้งานไม่ครบ' });
        }

        try {
            const existing = await pgPool.query(
                `SELECT r.* FROM chat_rooms r
                 JOIN chat_room_members m1 ON m1.room_id = r.room_id AND m1.account_id = $1
                 JOIN chat_room_members m2 ON m2.room_id = r.room_id AND m2.account_id = $2
                 WHERE r.room_type = 'DIRECT' AND r.is_active = true
                 LIMIT 1`,
                [String(my_account_id), String(target_account_id)]
            );
            if (existing.rows.length > 0) {
                return res.json({ success: true, room: existing.rows[0] });
            }

            const newRoom = await pgPool.query(
                `INSERT INTO chat_rooms (room_type, created_by) VALUES ('DIRECT', $1) RETURNING *`,
                [String(my_account_id)]
            );
            const room = newRoom.rows[0];

            await pgPool.query(
                `INSERT INTO chat_room_members (room_id, account_id, member_role)
                 VALUES ($1, $2, 'MEMBER'), ($1, $3, 'MEMBER')
                 ON CONFLICT DO NOTHING`,
                [room.room_id, String(my_account_id), String(target_account_id)]
            );
            res.json({ success: true, room });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });
// 4. ดึงข้อความในห้องแชท (รองรับ after_id รีเฟรชไว + ส่งสถานะการอ่าน)
    router.get('/rooms/:roomId/messages', async (req, res) => {
        const { roomId } = req.params;
        const { account_id, after_id = 0, limit = 80 } = req.query;

        try {
            const afterNum = Number(after_id) || 0;
            const result = await pgPool.query(
                `SELECT
                    msg.message_id, msg.room_id, msg.sender_account_id, msg.message_type,
                    msg.content, msg.media_urls, msg.reply_to_id, msg.created_at,
                    CONCAT(a.first_name, ' ', a.last_name) AS sender_name,
                    a.profile_image AS sender_avatar
                 FROM chat_messages msg
                 LEFT JOIN accounts a ON a.account_id::text = msg.sender_account_id
                 WHERE msg.room_id = $1 AND msg.is_deleted = false AND msg.message_id > $2
                 ORDER BY msg.created_at ASC
                 LIMIT $3`,
                [roomId, afterNum, Math.min(Number(limit) || 80, 200)]
            );

            // อัปเดตเวลาอ่านล่าสุดของเรา
            if (account_id) {
                await pgPool.query(
                    `UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = $1 AND account_id = $2`,
                    [roomId, String(account_id)]
                );
            }

            // ดึงเวลาอ่านล่าสุดของคนอื่นในห้อง (ใช้โชว์ ✓✓ อ่านแล้ว)
            const readRes = await pgPool.query(
                `SELECT MAX(last_read_at) AS max_other_read_at,
                        COUNT(*) FILTER (WHERE last_read_at IS NOT NULL)::int AS readers_count
                 FROM chat_room_members
                 WHERE room_id = $1 AND account_id <> $2 AND is_active = true`,
                [roomId, String(account_id || '')]
            );

            res.json({
                success: true,
                data: result.rows,
                max_other_read_at: readRes.rows[0]?.max_other_read_at || null
            });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 5. ส่งข้อความ (รองรับ TEXT / IMAGE_GROUP สูงสุด 20 รูป / VIDEO / AUDIO จาก R2)
    router.post('/rooms/:roomId/messages', async (req, res) => {
        const { roomId } = req.params;
        const { sender_account_id, message_type = 'TEXT', content = '', media_urls = [] } = req.body;

        if (!sender_account_id) return res.status(400).json({ success: false, message: 'Missing sender_account_id' });
        const safeUrls = Array.isArray(media_urls) ? media_urls.slice(0, 20) : [];

        try {
            const insertRes = await pgPool.query(
                `INSERT INTO chat_messages (room_id, sender_account_id, message_type, content, media_urls)
                 VALUES ($1, $2, $3, $4, $5::jsonb)
                 RETURNING *`,
                [roomId, String(sender_account_id), message_type, String(content || ''), JSON.stringify(safeUrls)]
            );

            let previewText = String(content || '').trim();
            if (!previewText) {
                if (message_type === 'IMAGE_GROUP') previewText = `📷 ส่งรูปภาพ ${safeUrls.length} รูป`;
                else if (message_type === 'VIDEO') previewText = '🎥 ส่งวิดีโอ';
                else if (message_type === 'AUDIO') previewText = '🎤 ส่งข้อความเสียง';
            }

            await pgPool.query(
                `UPDATE chat_rooms SET last_message_text = $1, last_message_at = NOW() WHERE room_id = $2`,
                [previewText.slice(0, 120), roomId]
            );
            await pgPool.query(
                `UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = $1 AND account_id = $2`,
                [roomId, String(sender_account_id)]
            );

            res.json({ success: true, data: insertRes.rows[0] });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 6. ค้นหาคนในหมู่บ้านเพื่อเริ่มแชทใหม่
    router.get('/contacts', async (req, res) => {
        const { account_id, q = '' } = req.query;
        try {
            const keyword = `%${String(q).trim()}%`;
            const result = await pgPool.query(
                `SELECT account_id, first_name, last_name, nickname, phone_number, profile_image
                 FROM accounts
                 WHERE account_id::text <> $1
                   AND (
                     village_id = (SELECT village_id FROM accounts WHERE account_id::text = $1 LIMIT 1)
                     OR ($2 <> '%%' AND (first_name ILIKE $2 OR last_name ILIKE $2 OR phone_number ILIKE $2))
                   )
                 ORDER BY first_name ASC
                 LIMIT 50`,
                [String(account_id || ''), keyword]
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    return router;
};