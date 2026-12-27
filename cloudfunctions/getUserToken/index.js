// getUserToken：把当前小程序用户的 access token 发给小程序端，并顺手存一份到数据库给网关用
//
// 用途：让「非小程序」的调用方（自建服务器、外部 Agent、OpenAI 客户端）也能吃到小程序成长计划额度。
// 平台只认三类允许来源，其中「小程序调用云函数」这一类可以携带用户身份；
// 把 token 交给网关（aiProxyHttp），网关以「小程序用户身份」调用模型，
// 平台就会按允许来源结算成长计划额度。
//
// 存储：每次调用都把最新凭证写入 ai_gateway_token/current，
// 网关（aiProxyHttp）用服务 API Key 转发时直接从那里取最新凭证。
//
// 安全约束：
// - token 只来自平台注入的位置（SCF: event.tcbContext / CBF: context.extendedContext /
//   HTTP 云函数: headers['x-cloudbase-context']），不从请求体里取，避免被伪造；
// - 控制台 / API / 其它来源一律拿不到；
// - 日志不打印 token，只打是否发放。
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

// 网关凭证集合（只存一条：_id = current）
const TOKEN_COLLECTION = 'ai_gateway_token';
const TOKEN_DOC_ID = 'current';

// 单实例每分钟最多 10 次，防止被刷
const RATE_LIMIT = 10;
const RATE_WINDOW = 60000;
var callTimes = [];

function rateLimited() {
  var now = Date.now();
  callTimes = callTimes.filter(function (t) { return now - t < RATE_WINDOW; });
  if (callTimes.length >= RATE_LIMIT) return true;
  callTimes.push(now);
  return false;
}

// 平台注入的用户 token：按 wx-server-sdk 的权威顺序取
function readPlatformToken(event, context) {
  if (context && context.extendedContext && context.extendedContext.accessToken) {
    return String(context.extendedContext.accessToken);
  }
  if (event && event.headers) {
    var raw = event.headers['x-cloudbase-context'] || event.headers['X-Cloudbase-Context'];
    if (raw) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.accessToken) return String(parsed.accessToken);
      } catch (err) {
        // 头不是 JSON 就忽略
      }
    }
  }
  if (event && event.tcbContext && event.tcbContext.accessToken) {
    return String(event.tcbContext.accessToken);
  }
  return '';
}

// 读 JWT 过期时间（毫秒），读不到返回 0
function readExpiry(token) {
  try {
    var parts = String(token).split('.');
    if (parts.length < 2) return 0;
    var json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    var claims = JSON.parse(json);
    return claims && claims.exp ? Number(claims.exp) * 1000 : 0;
  } catch (err) {
    return 0;
  }
}

// 把最新凭证写到网关凭证集合（覆盖同一条文档）
async function saveGatewayToken(token) {
  try {
    var db = cloud.database();
    await db.collection(TOKEN_COLLECTION).doc(TOKEN_DOC_ID).set({
      data: {
        token: token,
        expiresAt: readExpiry(token),
        updatedAt: Date.now()
      }
    });
    return true;
  } catch (err) {
    console.warn('[getUserToken] 保存网关凭证失败:', String((err && err.message) || err).slice(0, 120));
    return false;
  }
}

exports.main = async function (event, context) {
  if (rateLimited()) {
    return { ok: false, message: '调用过于频繁，请稍后再试' };
  }

  var token = readPlatformToken(event, context);
  if (!token) {
    // 不是小程序来源：不发放 token
    console.warn('[getUserToken] 非小程序来源，拒绝发放用户凭证');
    return { ok: false, message: '仅小程序来源可获取用户凭证' };
  }

  // 每次发放都同步到网关凭证（小程序打开时会自动调用本函数，凭证随之刷新）
  var saved = await saveGatewayToken(token);

  console.log('[getUserToken] 已向小程序来源发放用户凭证 saved=' + saved);
  return { ok: true, accessToken: token, expiresAt: readExpiry(token), saved: saved };
};
