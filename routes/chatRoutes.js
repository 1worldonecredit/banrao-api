const express = require('express');

module.exports = function createChatRouter(pgPool) {
    const router = express.Router();

    // 1. ซิงก์กรุ๊ปหมู่บ้านอัตโนมัติ
    router.post('/sync-village-group', async (req, res) => {
        const { account_id } = req.body;
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });

        try {
            const userRes = await pgPool.query(
                `SELECT a.account_id, a.village_id, v.village_no, v.village_name, v.headman_account_id
                 FROM user_accounts a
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

            const roomRes = await pgPool.query(
                `INSERT INTO chat_rooms (room_type, room_name, village_id, created_by, last_message_text)
                 VALUES ('VILLAGE_OFFICIAL', $1, $2, $3, 'ยินดีต้อนรับสู่กลุ่มประจำหมู่บ้าน')
                 ON CONFLICT (village_id) WHERE room_type = 'VILLAGE_OFFICIAL' AND village_id IS NOT NULL
                 DO UPDATE SET room_name = EXCLUDED.room_name
                 RETURNING *`,
                [groupName, String(village_id), String(headman_account_id || account_id)]
            );
            const room = roomRes.rows[0];

            await pgPool.query(
                `INSERT INTO chat_room_members (room_id, account_id, member_role)
                 SELECT $1, a.account_id::text,
                        CASE WHEN a.account_id::text = $3 THEN 'ADMIN' ELSE 'MEMBER' END
                 FROM user_accounts a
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

    // 2. ดึงรายการห้องแชททั้งหมด + รูปโปรไฟล์ทุกคนจาก citizen_profiles_media
    router.get('/rooms', async (req, res) => {
        const { account_id } = req.query;
        if (!account_id) return res.status(400).json({ success: false, message: 'Missing account_id' });

        try {
            const result = await pgPool.query(
                `SELECT
                    r.room_id, r.room_type, r.room_name, r.village_id,
                    COALESCE(
                      r.room_avatar,
                      (SELECT vm.image_url FROM village_media vm
                       WHERE vm.village_id::text = r.village_id::text
                       ORDER BY vm.created_at DESC NULLS LAST LIMIT 1)
                    ) AS room_avatar,
                    r.last_message_text, r.last_message_at,
                    m.member_role, m.is_pinned, m.is_muted, m.last_read_at,
                    (SELECT COUNT(*)::int FROM chat_room_members cm WHERE cm.room_id = r.room_id AND cm.is_active = true) AS member_count,
                    (SELECT COUNT(*)::int FROM chat_messages msg
                     WHERE msg.room_id = r.room_id AND msg.is_deleted = false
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
                            ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST
                            LIMIT 1) AS avatar_url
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
            console.error('Get Chat Rooms Error:', err);
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 3. เปิดแชทเดี่ยว 1-ต่อ-1 (ส่งชื่อ + รูปคู่สนทนากลับไปเลย ไม่ขึ้นคำว่า "ผู้ใช้งาน")
    router.post('/direct', async (req, res) => {
        const { my_account_id, target_account_id } = req.body;
        if (!my_account_id || !target_account_id) {
            return res.status(400).json({ success: false, message: 'ระบุบัญชีผู้ใช้งานไม่ครบ' });
        }

        try {
            const peerRes = await pgPool.query(
                `SELECT a.account_id,
                        COALESCE(NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''), p.nickname, 'ผู้ใช้งาน') AS peer_name,
                        (SELECT cpm.image_url FROM citizen_profiles_media cpm
                         WHERE cpm.profile_id = a.profile_id
                         ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST
                         LIMIT 1) AS peer_avatar
                 FROM user_accounts a
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 WHERE a.account_id::text = $1
                 LIMIT 1`,
                [String(target_account_id)]
            );
            const peer = peerRes.rows[0] || {};

            const existing = await pgPool.query(
                `SELECT r.* FROM chat_rooms r
                 JOIN chat_room_members m1 ON m1.room_id = r.room_id AND m1.account_id = $1
                 JOIN chat_room_members m2 ON m2.room_id = r.room_id AND m2.account_id = $2
                 WHERE r.room_type = 'DIRECT' AND r.is_active = true
                 LIMIT 1`,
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
                     VALUES ($1, $2, 'MEMBER'), ($1, $3, 'MEMBER')
                     ON CONFLICT DO NOTHING`,
                    [room.room_id, String(my_account_id), String(target_account_id)]
                );
            }

            res.json({
                success: true,
                room: {
                    ...room,
                    peer_account_id: peer.account_id || target_account_id,
                    peer_name: peer.peer_name || 'ผู้ใช้งาน',
                    peer_avatar: peer.peer_avatar || null
                }
            });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 4. ดึงข้อความในห้องแชท + รูปโปรไฟล์ผู้ส่ง + สถานะการอ่าน ✓✓
    router.get('/rooms/:roomId/messages', async (req, res) => {
        const { roomId } = req.params;
        const { account_id, after_id = 0, limit = 80 } = req.query;

        try {
            const afterNum = Number(after_id) || 0;
            const result = await pgPool.query(
                `SELECT
                    msg.message_id, msg.room_id, msg.sender_account_id, msg.message_type,
                    msg.content, msg.media_urls, msg.reply_to_id, msg.created_at,
                    COALESCE(NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), ''), p.nickname, 'สมาชิก') AS sender_name,
                    (SELECT cpm.image_url FROM citizen_profiles_media cpm
                     WHERE cpm.profile_id = a.profile_id
                     ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST
                     LIMIT 1) AS sender_avatar
                 FROM chat_messages msg
                 LEFT JOIN user_accounts a ON a.account_id::text = msg.sender_account_id
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 WHERE msg.room_id = $1 AND msg.is_deleted = false AND msg.message_id > $2
                 ORDER BY msg.created_at ASC
                 LIMIT $3`,
                [roomId, afterNum, Math.min(Number(limit) || 80, 200)]
            );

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

            res.json({
                success: true,
                data: result.rows,
                max_other_read_at: readRes.rows[0]?.max_other_read_at || null
            });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 5. ส่งข้อความ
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

    // 6. ค้นหาเพื่อนด้วยเบอร์โทร หรือ QR Code + รูปโปรไฟล์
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
                         ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST
                         LIMIT 1) AS avatar_url
                 FROM user_accounts a
                 LEFT JOIN user_profiles p ON p.profile_id = a.profile_id
                 LEFT JOIN villages v ON v.village_id = a.village_id
                 WHERE a.account_id::text <> $1
                   AND (${isQr ? 'a.account_id::text = $2' : 'a.username_phone = $2'})
                 LIMIT 1`,
                [String(my_account_id || ''), searchVal]
            );

            if (result.rows.length === 0) {
                return res.json({ success: false, message: 'ไม่พบผู้ใช้งานนี้ในระบบ' });
            }
            res.json({ success: true, user: result.rows[0] });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // 7. ดึงรายชื่อสมาชิกทั้งหมดในหมู่บ้านเดียวกัน + รูปโปรไฟล์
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
                     ORDER BY COALESCE(cpm.is_active, false) DESC, cpm.uploaded_at DESC NULLS LAST
                     LIMIT 1) AS avatar_url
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
            console.error('Get Village Members Error:', err);
            res.status(500).json({ success: false, message: err.message });
        }
    });

    return router;
};