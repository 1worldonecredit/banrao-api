const jwt = require("jsonwebtoken");

function requireAuthenticatedSession(req, res, next) {
  const authHeader = String(req.headers.authorization || "");
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const sessionToken = String(
    req.headers["x-session-token"] || req.body?.session_token || ""
  ).trim();
  const accountId = String(req.body?.account_id || req.query?.account_id || "").trim();

  if (!accountId || accountId.toUpperCase() === "GUEST" || (!bearerToken && !sessionToken)) {
    return res.status(401).json({
      success: false,
      code: "AUTH_REQUIRED",
      message: "กรุณาเข้าสู่ระบบก่อนทำรายการสั่งซื้อหรือเข้าถึงข้อมูลภายใน",
    });
  }
  return next();
}

function createDeviceSessionAuth(pgPool, jwtSecret) {
  return async function requireDeviceSession(req, res, next) {
    try {
      const authHeader = String(req.headers.authorization || "");
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const headerSessionToken = String(
        req.headers["x-session-token"] || req.body?.session_token || ""
      ).trim();

      let token = headerSessionToken;
      if (!token && bearerToken) {
        if (bearerToken.split(".").length === 3 && jwtSecret) {
          try {
            const decoded = jwt.verify(bearerToken, jwtSecret);
            token = String(decoded?.sid || "").trim();
          } catch {
            return res.status(401).json({
              success: false,
              code: "SESSION_REVOKED",
              message: "เซสชันไม่ถูกต้อง กรุณาเข้าสู่ระบบใหม่",
            });
          }
        } else {
          token = bearerToken;
        }
      }

      if (!token) {
        return res.status(401).json({
          success: false,
          code: "SESSION_REVOKED",
          message: "กรุณาเข้าสู่ระบบใหม่อีกครั้ง",
        });
      }

      const { rows } = await pgPool.query(
        `SELECT session_token, account_id, device_type, is_primary, last_seen_at
         FROM user_sessions
         WHERE session_token = $1 AND revoked_at IS NULL
         LIMIT 1`,
        [token]
      );

      if (rows.length === 0) {
        return res.status(401).json({
          success: false,
          code: "SESSION_REVOKED",
          message: "เซสชันถูกออกจากระบบแล้ว กรุณาเข้าสู่ระบบใหม่",
        });
      }

      const session = rows[0];
      req.session = session;

      const lastSeen = session.last_seen_at ? new Date(session.last_seen_at).getTime() : 0;
      if (Date.now() - lastSeen > 5 * 60 * 1000) {
        pgPool
          .query(`UPDATE user_sessions SET last_seen_at = NOW() WHERE session_token = $1`, [token])
          .catch(() => {});
      }

      return next();
    } catch (err) {
      console.error("requireDeviceSession error:", err.message);
      return res.status(500).json({
        success: false,
        message: "ไม่สามารถตรวจสอบสถานะการเข้าสู่ระบบได้",
      });
    }
  };
}

module.exports = { requireAuthenticatedSession, createDeviceSessionAuth };
