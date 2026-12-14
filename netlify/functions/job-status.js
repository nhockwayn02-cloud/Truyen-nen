const { getStore, connectLambda } = require("@netlify/blobs");
let _cors; try { _cors = require("../../lib/cors"); } catch (_) { _cors = { headers: () => ({ "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" }) }; }   // V14.10.0: không có helper ⇒ KHÔNG gửi Allow-Origin (fail-closed)
let _evt = null;
const crypto = require("crypto");

function getJobStore(event) {
  try { connectLambda(event); } catch (_) {}
  try { return getStore("story-jobs"); } catch (_) {
    const siteID = process.env.SITE_ID || process.env.NETLIFY_SITE_ID || process.env.BLOBS_SITE_ID;
    const token = process.env.NETLIFY_BLOBS_TOKEN || process.env.BLOBS_TOKEN || process.env.NETLIFY_API_TOKEN;
    if (siteID && token) return getStore({ name:"story-jobs", siteID, token });
    throw new Error("Netlify Blobs chưa cấu hình.");
  }
}
function hashSecret(v){ return crypto.createHash("sha256").update(String(v||"")).digest("hex"); }
function equalHash(a,b){ try{return crypto.timingSafeEqual(Buffer.from(a||""),Buffer.from(b||""));}catch(_){return false;} }
function jsonResponse(statusCode,obj){return {statusCode,headers:Object.assign({},_cors.headers(_evt,"GET, OPTIONS"),{"Content-Type":"application/json","Cache-Control":"no-store"}),body:JSON.stringify(obj)};}

exports.handler = async (event) => {
  _evt = event;
  if(event.httpMethod === "OPTIONS") return jsonResponse(204,{});
  if(event.httpMethod !== "GET") return jsonResponse(405,{error:"Method not allowed"});
  const jobId = event.queryStringParameters?.jobId;
  /* V14.10.0 (P1-1): token job đi qua Authorization: Bearer. Token trong URL (query) là KIỂU CŨ, chỉ còn để tương thích client cũ;
     REQUIRE_HARDENED_SECURITY=1 hoặc REJECT_QUERY_TOKEN=1 ⇒ TỪ CHỐI (token trong URL lọt vào log/Referer/lịch sử). Kế hoạch loại bỏ: V14.11 bỏ hẳn nhánh query. */
  const _h = event.headers || {}, _bearer = String(_h.authorization || _h.Authorization || "").replace(/^Bearer\s+/i, "");
  const _q = event.queryStringParameters?.token || "";
  if (_q && !_bearer && (process.env.REJECT_QUERY_TOKEN === "1" || process.env.REQUIRE_HARDENED_SECURITY === "1")) return jsonResponse(400, { error: "Token job phải gửi qua header Authorization: Bearer (query string bị từ chối)." });
  const accessToken = _bearer || _q;
  if(!jobId) return jsonResponse(400,{error:"Missing jobId"});
  try{
    const store=getJobStore(event);
    const job=await store.get(jobId,{type:"json"});
    if(!job) return jsonResponse(404,{error:"Job not found"});
    if(job.accessTokenHash && !equalHash(job.accessTokenHash,hashSecret(accessToken))) return jsonResponse(403,{error:"Token không hợp lệ"});

    // ack=1: client đã đồng bộ xong -> xoá job (truyện + dữ liệu) khỏi Blobs ngay, không đợi hết hạn.
    if(event.queryStringParameters?.ack==="1"){
      if(job.status==="completed"||job.status==="failed"){ try{ await store.delete(jobId); }catch(_){} return jsonResponse(200,{deleted:true,jobId}); }
      return jsonResponse(409,{error:"Job chưa kết thúc, không thể xoá."});
    }
    const safe={
      schemaVersion:job.schemaVersion||10.2,
      jobId:job.jobId,
      storyId:job.storyId||null,
      baseChapterCount:job.baseChapterCount||0,
      status:job.status,
      progress:job.progress,
      createdAt:job.createdAt,
      updatedAt:job.updatedAt,
      completedAt:job.completedAt||null,
      error:job.error||null,
      resultChapter:job.resultChapter||null,
      resumeCheckpoint:(job.resumeCheckpoint && (job.status==="failed"||job.status==="completed"||(job.status==="running" && Date.now()-(Number(job.updatedAt)||0)>240000)))?job.resumeCheckpoint:null, // V14.8.3: chỉ trả khi job đã dừng/hết hạn

      qualityGateFailed:!!job.qualityGateFailed,
      phase:job.phase||null, chapterState:job.chapterState||null, completionVerified:job.completionVerified===true, completionState:job.completionState||null, pausedReason:job.pausedReason||null, budgetReport:job.budgetReport||null,   // V14.10.0
      draftOnly:!!job.draftOnly,
      postProcessStatus:job.postProcessStatus||null,
      postProcessError:job.postProcessError||null,
      postProcessFailed:job.postProcessFailed||[],
      postProcessOptionalFailed:job.postProcessOptionalFailed||[], postProcessOverall:job.postProcessOverall||null,
      newChapterCount:job.storyState?.chapters?.length||0
    };
    if(job.status === "completed" && job.storyState) safe.storyState=job.storyState;
    return jsonResponse(200,safe);
  }catch(err){return jsonResponse(500,{error:err.message||"Lỗi server"});}
};
