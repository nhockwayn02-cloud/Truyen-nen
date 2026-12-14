const { securityAudit } = require("../../lib/security");
let _cors; try { _cors = require("../../lib/cors"); } catch (_) { _cors = { headers: () => ({ "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" }) }; }   // V14.10.0: không có helper ⇒ KHÔNG gửi Allow-Origin (fail-closed)
let _evt = null;


function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      ..._cors.headers(_evt, "GET, OPTIONS"),
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(body)
  };
}

exports.handler = async (event) => {
  _evt = event;
  if (event.httpMethod === "OPTIONS") return response(204, {});
  if (event.httpMethod !== "GET") return response(405, { error: "Method not allowed" });
  return response(200, securityAudit(process.env));
};
