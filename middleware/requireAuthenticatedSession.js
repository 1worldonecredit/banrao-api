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

module.exports = { requireAuthenticatedSession };
