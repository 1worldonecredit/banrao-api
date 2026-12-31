const express = require('express');
const crypto = require('crypto');

function getClientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '')
    .split(',')[0]
    .trim();
}

function parseDeviceLabel(ua = '') {
  const s = String(ua || '');
  let os = 'อุปกรณ์ไม่ทราบชื่อ';
  if (/iPhone/i.test(s)) os = 'iPhone';
  else if (/iPad/i.test(s)) os = 'iPad';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/Windows/i.test(s)) os = 'Windows';
  else if (/Macintosh|Mac OS/i.test(s)) os = 'Mac';
  else if (/Linux/i.test(s)) os = 'Linux';

  let browser = 'เบราว์เซอร์';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/Chrome\//i.test(s) && !/Edg\//i.test(s)) browser = 'Chrome';
  else if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) browser = 'Safari';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';

  return `${browser} • ${os}`;
}

// ตรวจจับมือถือจาก User-Agent (กันเบราว์เซอร์คอมฯ และ iPad โหมดเดสก์ท็อป)
function isMobileRequest(req) {
  const ua = String(req.headers['user-agent'] || '');
  if (/iPad|Tablet/i.test(ua)) return false;
  return /Android.*Mobile|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

/**
 * ฟังก์ชันเช็กเงื่อนไขตอน Login ด้วยรหัสผ่านปกติ (เรียกใช้จาก API Login เดิม)
 */
async function handlePasswordLoginDeviceCheck({ pgPool, req, accountId }) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 240);
  const ip = getClientIp(req);
  const deviceName = parseDeviceLabel(ua);
  const isMobile = isMobileRequest(req);

  // 1) ถ้าไม่ใช่ "มือถือ" -> บล็อกรหัสผ่านทันที + ส่งแจ้งเตือนไปที่มือถือเครื่องหลัก
  if (!isMobile) {
    const alertId = `al-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    await pgPool.query(
      `INSERT INTO security_login_alerts
         (alert_id, account_id, alert_type, device_name, device_type, ip_address, user_agent, status, expires_at)
       VALUES ($1, $2, 'DESKTOP_PASSWORD_BLOCKED', $3, 'DESKTOP', $4, $5, 'PENDING', NOW() + INTERVAL '10 minutes')`,
      [alertId, String(accountId), deviceName, ip, ua]
    );
    return {
      action: 'BLOCK_DESKTOP_USE_QR',
      httpStatus: 403,
      body: {
        success: false,
        code: 'DESKTOP_MUST_USE_QR',
        message: 'เครื่องที่ไม่ใช่มือถือ ต้องเข้าสู่ระบบด้วยการสแกน QR Code จากมือถือเครื่องหลักเท่านั้น'
      }
    };
  }

  // 2) ถ้าเป็นมือถือ -> เช็กว่ามี "มือถือเครื่องหลัก" ล็อกอินค้างอยู่หรือไม่
  const activePrimary = await pgPool.query(
    `SELECT session_id, session_token FROM user_sessions
     WHERE account_id = $1 AND device_type = 'MOBILE' AND is_primary = TRUE AND revoked_at IS NULL
     LIMIT 1`,
    [String(accountId)]
  );

  // ยังไม่มีเครื่องหลัก -> สร้าง Session มือถือเครื่องหลักได้เลย
  if (activePrimary.rows.length === 0) {
    const token = crypto.randomBytes(32).toString('hex');
    await pgPool.query(
      `INSERT INTO user_sessions (session_token, account_id, device_name, device_type, is_primary, ip_address, user_agent)
       VALUES ($1, $2, $3, 'MOBILE', TRUE, $4, $5)`,
      [token, String(accountId), deviceName, ip, ua]
    );
    return { action: 'LOGIN_OK', token, device_type: 'MOBILE', is_primary: true };
  }

  // มีมือถือเครื่องหลักอยู่แล้ว -> ห้ามออก Token ทันที! ส่งแจ้งเตือนไปถามเครื่องหลักก่อน
  const alertId = `al-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const pollToken = crypto.randomBytes(24).toString('hex');
  await pgPool.query(
    `INSERT INTO security_login_alerts
       (alert_id, account_id, poll_token, alert_type, device_name, device_type, ip_address, user_agent, status, expires_at)
     VALUES ($1, $2, $3, 'SECOND_MOBILE_ATTEMPT', $4, 'MOBILE', $5, $6, 'PENDING', NOW() + INTERVAL '2 minutes')`,
    [alertId, String(accountId), pollToken, deviceName, ip, ua]
  );

  return {
    action: 'PENDING_PRIMARY_APPROVAL',
    httpStatus: 202,
    body: {
      success: false,
      code: 'PENDING_PRIMARY_APPROVAL',
      status: 'PENDING_APPROVAL',
      alert_id: alertId,
      poll_token: pollToken,
      message: 'บัญชีนี้ล็อกอินอยู่บนมือถือเครื่องหลักแล้ว ระบบได้ส่งแจ้งเตือนไปให้เครื่องหลักยืนยัน'
    }
  };
}

function createDeviceAuthRouter(pgPool, { requireAuth, getUserByAccountId, signSessionJwt }) {

  const router = express.Router();

  // ================= A) ฝั่งเครื่องรอง (PC / คอมฯ): สร้าง QR รอให้มือถือสแกน =================
  router.post('/qr/create', async (req, res) => {
    try {
      const challengeId = `qr-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const qrToken = crypto.randomBytes(24).toString('hex');
      const pollToken = crypto.randomBytes(24).toString('hex');
      const shortCode = String(crypto.randomInt(100000, 1000000));
      const ua = String(req.headers['user-agent'] || '').slice(0, 240);
      const ip = getClientIp(req);
      const deviceName = String(req.body?.device_name || parseDeviceLabel(ua)).slice(0, 100);

      await pgPool.query(
        `INSERT INTO login_qr_challenges
           (challenge_id, qr_token, poll_token, short_code, device_name, device_type, ip_address, user_agent, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'DESKTOP', $6, $7, 'PENDING', NOW() + INTERVAL '2 minutes')`,
        [challengeId, qrToken, pollToken, shortCode, deviceName, ip, ua]
      );

      res.json({
        success: true,
        challenge_id: challengeId,
        qr_payload: `BANRAO_LOGIN:${qrToken}`,
        poll_token: pollToken,
        short_code: shortCode,
        expires_in_sec: 120
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ฝั่งคอมฯ ยิงเช็กสถานะ QR ทุก 2 วินาที
  router.get('/qr/status', async (req, res) => {
    const { challenge_id, poll_token } = req.query;
    if (!challenge_id || !poll_token) return res.status(400).json({ success: false });
    try {
      const { rows } = await pgPool.query(
        `SELECT * FROM login_qr_challenges WHERE challenge_id = $1 AND poll_token = $2 LIMIT 1`,
        [String(challenge_id), String(poll_token)]
      );
      const row = rows[0];
      if (!row) return res.status(404).json({ success: false, status: 'EXPIRED' });

      if (['PENDING', 'SCANNED'].includes(row.status) && new Date(row.expires_at).getTime() <= Date.now()) {
        await pgPool.query(`UPDATE login_qr_challenges SET status = 'EXPIRED' WHERE challenge_id = $1`, [row.challenge_id]);
        return res.json({ success: true, status: 'EXPIRED' });
      }

      if (row.status === 'APPROVED') {
        // ส่งมอบ Token ครั้งเดียวแล้วเปลี่ยนเป็น CONSUMED และล้างออกจากตารางชั่วคราว
        const consumed = await pgPool.query(
          `UPDATE login_qr_challenges
           SET status = 'CONSUMED', consumed_at = NOW()
           WHERE challenge_id = $1 AND poll_token = $2 AND status = 'APPROVED' AND expires_at > NOW()
           RETURNING account_id, issued_session_token`,
          [String(challenge_id), String(poll_token)]
        );
        if (consumed.rows.length === 0) return res.json({ success: true, status: 'EXPIRED' });

        const { account_id, issued_session_token } = consumed.rows[0];
        pgPool.query(`UPDATE login_qr_challenges SET issued_session_token = NULL WHERE challenge_id = $1`, [String(challenge_id)]).catch(() => {});
        const user = getUserByAccountId ? await getUserByAccountId(account_id) : { account_id };
                const jwtToken = signSessionJwt ? signSessionJwt(user, issued_session_token) : issued_session_token;
        return res.json({
          success: true,
          status: 'APPROVED',
          token: jwtToken,
          session_token: issued_session_token,
          user,
          userData: user
        });

      }

      res.json({ success: true, status: row.status });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ฝั่งมือถือเครื่องที่ 2 ยิงเช็กผลหลังใส่รหัสผ่านแล้วรอเครื่องหลักกดยืนยัน
  router.get('/alerts/status', async (req, res) => {
    const { alert_id, poll_token } = req.query;
    if (!alert_id || !poll_token) return res.status(400).json({ success: false });
    try {
      const { rows } = await pgPool.query(
        `SELECT * FROM security_login_alerts WHERE alert_id = $1 AND poll_token = $2 LIMIT 1`,
        [String(alert_id), String(poll_token)]
      );
      const row = rows[0];
      if (!row) return res.status(404).json({ success: false, status: 'EXPIRED' });

      if (row.status === 'PENDING' && new Date(row.expires_at).getTime() <= Date.now()) {
        await pgPool.query(`UPDATE security_login_alerts SET status = 'EXPIRED' WHERE alert_id = $1`, [row.alert_id]);
        return res.json({ success: true, status: 'EXPIRED' });
      }

      if (row.status === 'APPROVED') {
        const consumed = await pgPool.query(
          `UPDATE security_login_alerts
           SET status = 'CONSUMED', consumed_at = NOW()
           WHERE alert_id = $1 AND poll_token = $2 AND status = 'APPROVED' AND expires_at > NOW()
           RETURNING account_id, issued_session_token`,
          [String(alert_id), String(poll_token)]
        );
        if (consumed.rows.length === 0) return res.json({ success: true, status: 'EXPIRED' });

        const { account_id, issued_session_token } = consumed.rows[0];
        pgPool.query(`UPDATE security_login_alerts SET issued_session_token = NULL WHERE alert_id = $1`, [String(alert_id)]).catch(() => {});
        const user = getUserByAccountId ? await getUserByAccountId(account_id) : { account_id };
               const jwtToken = signSessionJwt ? signSessionJwt(user, issued_session_token) : issued_session_token;
        return res.json({
          success: true,
          status: 'APPROVED',
          token: jwtToken,
          session_token: issued_session_token,
          user,
          userData: user
        });

      }

      res.json({ success: true, status: row.status });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ================= B) ฝั่งมือถือเครื่องหลัก (ต้องล็อกอินแล้วเท่านั้น) =================
  router.post('/qr/scan', requireAuth, async (req, res) => {
    if (!req.session?.is_primary) {
      return res.status(403).json({ success: false, message: 'อนุญาตเฉพาะมือถือเครื่องหลักเท่านั้น' });
    }
    const rawQr = String(req.body?.qr_payload || '').trim();
    const shortCode = String(req.body?.short_code || '').trim();
    const qrToken = rawQr.startsWith('BANRAO_LOGIN:') ? rawQr.replace('BANRAO_LOGIN:', '').trim() : '';

    if (!qrToken && !shortCode) {
      return res.status(400).json({ success: false, message: 'กรุณาสแกน QR หรือกรอกรหัส 6 หลัก' });
    }

    try {
      const { rows } = await pgPool.query(
        `UPDATE login_qr_challenges
         SET status = 'SCANNED', account_id = $1
         WHERE ${qrToken ? 'qr_token = $2' : 'short_code = $2'}
           AND status IN ('PENDING', 'SCANNED')
           AND expires_at > NOW()
         RETURNING challenge_id, device_name, device_type, ip_address, created_at, expires_at`,
        [String(req.session.account_id), qrToken || shortCode]
      );

      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'QR Code หมดอายุหรือไม่ถูกต้อง กรุณารีเฟรช QR บนหน้าคอมฯ' });
      }
      res.json({ success: true, challenge: rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  router.post('/qr/respond', requireAuth, async (req, res) => {
    if (!req.session?.is_primary) {
      return res.status(403).json({ success: false, message: 'อนุญาตเฉพาะมือถือเครื่องหลักเท่านั้น' });
    }
    const { challenge_id, action } = req.body; // 'APPROVE' | 'REJECT'
    const myAccountId = String(req.session.account_id);

    try {
      const found = await pgPool.query(
        `SELECT * FROM login_qr_challenges
         WHERE challenge_id = $1 AND account_id = $2 AND status IN ('PENDING', 'SCANNED') AND expires_at > NOW()
         LIMIT 1`,
        [String(challenge_id), myAccountId]
      );
      const ch = found.rows[0];
      if (!ch) return res.status(404).json({ success: false, message: 'คำขอหมดอายุแล้ว' });

      if (action === 'APPROVE') {
        // เตะเครื่องรอง (PC/คอมฯ) ตัวเก่าออกก่อน ให้เหลือเชื่อมได้ทีละ 1 เครื่อง
        await pgPool.query(
          `UPDATE user_sessions
           SET revoked_at = NOW(), revoke_reason = 'REPLACED_BY_NEW_DESKTOP', kicked_by_account_id = $1
           WHERE account_id = $1 AND device_type <> 'MOBILE' AND revoked_at IS NULL`,
          [myAccountId]
        );

        const newToken = crypto.randomBytes(32).toString('hex');
        await pgPool.query(
          `INSERT INTO user_sessions
             (session_token, account_id, device_name, device_type, is_primary, ip_address, user_agent, approved_by_session)
           VALUES ($1, $2, $3, 'DESKTOP', FALSE, $4, $5, $6)`,
          [newToken, myAccountId, ch.device_name || 'คอมพิวเตอร์', ch.ip_address || '', ch.user_agent || '', req.session.session_token]
        );

        await pgPool.query(
          `UPDATE login_qr_challenges
           SET status = 'APPROVED', issued_session_token = $2, responded_at = NOW()
           WHERE challenge_id = $1`,
          [ch.challenge_id, newToken]
        );
        return res.json({ success: true, status: 'APPROVED', message: 'อนุมัติการเข้าสู่ระบบเรียบร้อยแล้ว' });
      }

      // ถ้าตอบ "ไม่ใช่" -> เตะออกและบันทึกประวัติ
      await pgPool.query(
        `UPDATE login_qr_challenges SET status = 'REJECTED_KICKED', responded_at = NOW() WHERE challenge_id = $1`,
        [ch.challenge_id]
      );
      res.json({ success: true, status: 'REJECTED_KICKED', message: 'ปฏิเสธและเตะออกเรียบร้อยแล้ว' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // มือถือเครื่องหลักดึงรายการแจ้งเตือน "มีคนพยายามเข้าระบบ"
  router.get('/alerts/pending', requireAuth, async (req, res) => {
    if (!req.session?.is_primary) return res.json({ success: true, alerts: [] });
    try {
      const { rows } = await pgPool.query(
        `SELECT alert_id, alert_type, device_name, device_type, ip_address, created_at, expires_at
         FROM security_login_alerts
         WHERE account_id = $1 AND status = 'PENDING' AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [String(req.session.account_id)]
      );
      res.json({ success: true, alerts: rows });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // มือถือเครื่องหลักกดตอบ "ใช่" หรือ "ไม่ใช่ (เตะออกเลย)"
  router.post('/alerts/respond', requireAuth, async (req, res) => {
    if (!req.session?.is_primary) {
      return res.status(403).json({ success: false, message: 'อนุญาตเฉพาะมือถือเครื่องหลักเท่านั้น' });
    }
    const { alert_id, action } = req.body; // 'APPROVE' | 'REJECT'
    const myAccountId = String(req.session.account_id);

    try {
      const found = await pgPool.query(
        `SELECT * FROM security_login_alerts
         WHERE alert_id = $1 AND account_id = $2 AND status = 'PENDING' AND expires_at > NOW()
         LIMIT 1`,
        [String(alert_id), myAccountId]
      );
      const alertRow = found.rows[0];
      if (!alertRow) return res.status(404).json({ success: false, message: 'รายการนี้หมดอายุหรือจัดการไปแล้ว' });

      if (action === 'APPROVE') {
        if (alertRow.alert_type === 'SECOND_MOBILE_ATTEMPT') {
          // สลับให้มือถือเครื่องใหม่เป็นเครื่องหลักแทน -> เตะเครื่องเก่าออก
          await pgPool.query(
            `UPDATE user_sessions
             SET revoked_at = NOW(), revoke_reason = 'REPLACED_BY_NEW_MOBILE', kicked_by_account_id = $1
             WHERE account_id = $1 AND device_type = 'MOBILE' AND revoked_at IS NULL`,
            [myAccountId]
          );

          const newToken = crypto.randomBytes(32).toString('hex');
          await pgPool.query(
            `INSERT INTO user_sessions (session_token, account_id, device_name, device_type, is_primary, ip_address, user_agent)
             VALUES ($1, $2, $3, 'MOBILE', TRUE, $4, $5)`,
            [newToken, myAccountId, alertRow.device_name || 'มือถือ', alertRow.ip_address || '', alertRow.user_agent || '']
          );

          await pgPool.query(
            `UPDATE security_login_alerts
             SET status = 'APPROVED', issued_session_token = $2, responded_at = NOW()
             WHERE alert_id = $1`,
            [alertRow.alert_id, newToken]
          );
          return res.json({ success: true, status: 'REPLACED', message: 'อนุญาตและสลับเครื่องหลักเรียบร้อยแล้ว' });
        }

        // กรณี DESKTOP_PASSWORD_BLOCKED: แค่รับทราบ ยังไม่ให้ Token (ต้องไปสแกน QR เท่านั้น)
        await pgPool.query(
          `UPDATE security_login_alerts SET status = 'APPROVED', responded_at = NOW() WHERE alert_id = $1`,
          [alertRow.alert_id]
        );
        return res.json({ success: true, status: 'ACKNOWLEDGED', message: 'รับทราบแล้ว กรุณาสแกน QR เพื่อเข้าคอมพิวเตอร์' });
      }

      // ถ้าตอบ "ไม่ใช่" -> เตะออก/ปฏิเสธทันที และบันทึก Audit
      await pgPool.query(
        `UPDATE security_login_alerts SET status = 'REJECTED_KICKED', responded_at = NOW() WHERE alert_id = $1`,
        [alertRow.alert_id]
      );
      res.json({ success: true, status: 'REJECTED_KICKED', message: 'ปฏิเสธและเตะออกเรียบร้อยแล้ว แนะนำให้เปลี่ยนรหัสผ่าน' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ดูอุปกรณ์ที่กำลังล็อกอินอยู่ (ไม่ส่ง raw token ออกไป)
  router.get('/sessions', requireAuth, async (req, res) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT session_id, device_name, device_type, is_primary, ip_address, created_at, last_seen_at,
                (session_token = $2) AS is_current
         FROM user_sessions
         WHERE account_id = $1 AND revoked_at IS NULL
         ORDER BY is_primary DESC, created_at DESC`,
        [String(req.session.account_id), req.session.session_token]
      );
      res.json({ success: true, sessions: rows });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // เตะอุปกรณ์เครื่องรองออกจากระบบทันที
  router.post('/sessions/kick', requireAuth, async (req, res) => {
    if (!req.session?.is_primary) {
      return res.status(403).json({ success: false, message: 'อนุญาตเฉพาะมือถือเครื่องหลักเท่านั้น' });
    }
    const { session_id } = req.body;
    try {
      await pgPool.query(
        `UPDATE user_sessions
         SET revoked_at = NOW(), revoke_reason = 'KICKED_BY_PRIMARY_MOBILE', kicked_by_account_id = $1
         WHERE session_id = $2 AND account_id = $1 AND revoked_at IS NULL`,
        [String(req.session.account_id), Number(session_id)]
      );
      res.json({ success: true, message: 'เตะอุปกรณ์ออกจากระบบแล้ว' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

    // ออกจากระบบเฉพาะเครื่องนี้ (ไม่ลบแถวทิ้ง เก็บประวัติไว้ตรวจย้อนหลัง)
  router.post('/logout', requireAuth, async (req, res) => {
    try {
      await pgPool.query(
        `UPDATE user_sessions
         SET revoked_at = NOW(), revoke_reason = 'USER_LOGOUT'
         WHERE session_token = $1 AND revoked_at IS NULL`,
        [req.session.session_token]
      );
      res.json({ success: true, message: 'ออกจากระบบเรียบร้อยแล้ว' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });


  return router;
}

module.exports = { createDeviceAuthRouter, handlePasswordLoginDeviceCheck };
