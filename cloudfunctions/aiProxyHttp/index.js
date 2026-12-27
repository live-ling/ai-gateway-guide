// aiProxyHttp：OpenAI 通用格式的 AI 网关（HTTP 云函数，支持 SSE 流式）
//
// 对外挂在 https://<默认网关域名>/api/v1（网关转发到本函数）。
//
// 鉴权（X-Api-Key 或 Authorization: Bearer）：
// 1) 服务 API Key（PROXY_API_KEY）：网关稳定 Key。网关取小程序最新上报的用户凭证
//    （ai_gateway_token/current，由 getUserToken 云函数写入）以「小程序用户身份」调用模型，
//    消耗小程序成长计划额度。客户端不需要自己换凭证。
// 2) 小程序用户凭证（我的 → 接口设置 → AI 访问凭证，JWT）：直接按用户身份调用。
//
// 额度：只走成长计划分组（cloudbase 优先，hunyuan-exp 兜底），不回退套餐分组。
const http = require('http');
const { URL } = require('url');
const tcb = require('@cloudbase/node-sdk');

const ENV_ID = process.env.TCB_ENV || '';
const ACCESS_KEY = process.env.CLOUDBASE_APIKEY || '';
const PROXY_API_KEY = String(process.env.PROXY_API_KEY || '');

// 成长计划分组：
// - cloudbase：官方《小程序成长计划使用指南》的分组，生文（hy4-flash / hy4 / deepseek-v4.1-flash）
//   与生图（hy-image-v3.5-preview）都在这里；允许来源（小程序用户身份）无需启用模型即可调用。
// - hunyuan-exp：旧分组，兜底用（平台会把它路由到已下线的 hy3，仅作最后兜底）。
const GROWTH_GROUP = 'cloudbase';
const PLAN_GROUP = 'hunyuan-exp';
const PLAN_TEXT_MODELS = ['deepseek-v4.1-flash', 'hy4-flash', 'hy4', 'hy4-preview'];
const PLAN_IMAGE_MODEL = 'hy-image-v3.5-preview';
const DEFAULT_PLAN_MODEL = 'deepseek-v4.1-flash';

// 环境变量只用于联调与自检，线上不要设置
const TEXT_GROUP = process.env.AI_TEXT_GROUP || PLAN_GROUP;
const TEXT_MODEL = process.env.AI_TEXT_MODEL || DEFAULT_PLAN_MODEL;
const IMAGE_GROUP = process.env.AI_IMAGE_GROUP || PLAN_GROUP;
const IMAGE_MODEL = process.env.AI_IMAGE_MODEL || PLAN_IMAGE_MODEL;

const USER_TEXT_GROUPS = [GROWTH_GROUP, PLAN_GROUP];
const USER_IMAGE_GROUPS = [GROWTH_GROUP, PLAN_GROUP];
const ADMIN_TEXT_GROUPS = [TEXT_GROUP];
const ADMIN_IMAGE_GROUPS = [IMAGE_GROUP];
// 上下文预算（残血稳妥档）：模型是 1M token 上下文（deepseek-v4.1-flash），输入预算取 512K token，留近一半给输出。
// 标定：中文 ≈1 token/字，英文/代码 ≈0.2–0.3 token/字符；tools 的 token 先从预算里扣。
// 另设 450 万字符硬上限 + 网关请求体 6MB 上限（实测 6MB 可过、8MB 被 406 拒）。
const MAX_INPUT_TOKENS = 512000;
const MAX_TOTAL_CHARS = 4500000;
const MAX_PROMPT_LENGTH = MAX_TOTAL_CHARS;     // 单条消息不再单独截断，只受总预算约束
const MAX_TOOL_RESULT_LENGTH = MAX_TOTAL_CHARS;
const MAX_MESSAGES = 1000;

// 粗略 token 估算：CJK 按 1 token/字，其它按 0.3 token/字符（实测中文 1.0、英文 0.2、代码 0.27）
function estimateTokens(text) {
  var s = String(text || '');
  var cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) * 0.3);
}
// 生图耗时约 15s+；SDK 默认请求超时 15s（会直接报 request timeout），这里调大到 180s（云函数超时 900s）
const REQUEST_TIMEOUT_MS = 180000;
const MODEL_CATALOG = [
  { id: 'deepseek-v4.1-flash', owned_by: 'deepseek' },
  { id: 'hy4-flash', owned_by: 'hunyuan' },
  { id: 'hy4', owned_by: 'hunyuan' },
  { id: 'hy4-preview', owned_by: 'hunyuan' },
  { id: PLAN_IMAGE_MODEL, owned_by: 'hunyuan' }
];

// ---------- 基础工具 ----------
function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function sendError(res, status, message, type, code) {
  sendJson(res, status, {
    error: { message: message, type: type || 'invalid_request_error', param: null, code: code || null }
  });
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    var raw = '';
    req.on('data', function (chunk) { raw += chunk; });
    req.on('end', function () {
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (err) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// API Key：X-Api-Key 或 Authorization: Bearer
function readApiKey(req) {
  var headers = req.headers || {};
  var key = headers['x-api-key'] || headers['api-key'];
  if (key) return String(key).trim();
  var auth = headers['authorization'];
  if (auth) {
    var matched = /^Bearer\s+(.+)$/i.exec(String(auth).trim());
    if (matched) return matched[1].trim();
  }
  return '';
}

// 小程序用户 token：请求体里的 tcbContext，或 x-cloudbase-context 头，
// 或直接放在 X-Api-Key / Authorization: Bearer 里
function readUserToken(body, req, fallbackToken) {
  if (body && body.tcbContext && body.tcbContext.accessToken) {
    return String(body.tcbContext.accessToken);
  }
  var raw = (req.headers || {})['x-cloudbase-context'];
  if (raw) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.accessToken) return String(parsed.accessToken);
    } catch (err) { /* 忽略非法头 */ }
  }
  if (fallbackToken) return String(fallbackToken);
  return '';
}

// ---------- 网关稳定 Key 对应的用户凭证 ----------
// 小程序每次打开都会调 getUserToken 把最新凭证写到 ai_gateway_token/current；
// 网关用服务 Key 转发时从这里取，内存缓存 30 秒。
const TOKEN_COLLECTION = 'ai_gateway_token';
const TOKEN_DOC_ID = 'current';
const TOKEN_CACHE_MS = 30 * 1000;
var tokenCache = { value: '', time: 0 };

// 读 JWT 的过期时间（毫秒）；读不到返回 0
function readJwtExpiry(token) {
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

async function loadStoredToken() {
  if (tokenCache.value && Date.now() - tokenCache.time < TOKEN_CACHE_MS) {
    return tokenCache.value;
  }
  try {
    var admin = tcb.init({ env: ENV_ID, accessKey: ACCESS_KEY });
    var res = await admin.database().collection(TOKEN_COLLECTION).doc(TOKEN_DOC_ID).get();
    var data = res && res.data;
    var doc = Array.isArray(data) ? data[0] : data;
    var token = doc && doc.token ? String(doc.token) : '';
    if (token) {
      tokenCache = { value: token, time: Date.now() };
    }
    return token;
  } catch (err) {
    console.warn('[aiProxyHttp] 读取网关凭证失败:', errorText(err).slice(0, 120));
    return '';
  }
}

// ---------- AI 客户端 ----------
function makeApp(userToken) {
  var opts = { env: ENV_ID, timeout: REQUEST_TIMEOUT_MS };
  if (String(process.env.AI_IDENTITY || '') !== 'role') {
    opts.accessKey = ACCESS_KEY;
  }
  if (userToken) {
    opts.user = { event: { tcbContext: { accessToken: userToken } } };
  }
  return tcb.init(opts);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(function (part) {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    }).join('\n');
  }
  if (content == null) return '';
  return String(content);
}

// 规范化消息：保留 system / user / assistant，
// 以及 tool calling 需要的 assistant.tool_calls 与 role=tool（tool_call_id + 结果）；
// OpenAI 新客户端可能用 role=developer 表示系统指令，这里统一映射为 system
function normalizeMessages(body) {
  var messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length && body.prompt) {
    messages = [{ role: 'user', content: String(body.prompt) }];
  }
  var all = [];
  for (var i = 0; i < messages.length; i++) {
    var m = messages[i];
    if (!m || !m.role) continue;
    var role = m.role === 'developer' ? 'system' : m.role;

    if (role === 'tool') {
      all.push({
        role: 'tool',
        tool_call_id: String(m.tool_call_id || ''),
        content: textOf(m.content).slice(0, MAX_TOOL_RESULT_LENGTH)
      });
      continue;
    }

    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      all.push({
        role: 'assistant',
        content: textOf(m.content).slice(0, MAX_PROMPT_LENGTH),
        tool_calls: m.tool_calls.map(function (tc) {
          var fn = (tc && tc.function) || {};
          return {
            id: String((tc && tc.id) || ''),
            type: (tc && tc.type) || 'function',
            function: {
              name: String(fn.name || ''),
              arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {})
            }
          };
        })
      });
      continue;
    }

    if (role !== 'user' && role !== 'assistant' && role !== 'system') continue;
    var content = textOf(m.content);
    if (!content) continue;
    all.push({ role: role, content: content.slice(0, MAX_PROMPT_LENGTH) });
  }

  // 组装顺序：system 全部保留 → 首条 user（通常是任务/规则）→ 其余消息从最新往回装到 token/字符预算。
  // 不能只取前 N 条：长会话（agent / tool 循环）会把最新的问题与工具结果丢掉，模型就「不分上下文」
  var sysMsgs = [];
  var firstUser = null;
  var rest = [];
  for (var k = 0; k < all.length; k++) {
    var item = all[k];
    if (item.role === 'system') { sysMsgs.push(item); continue; }
    if (!firstUser && item.role === 'user') { firstUser = item; continue; }
    rest.push(item);
  }
  function tokenOf(x) {
    var n = estimateTokens(x && x.content ? x.content : '');
    if (x && x.tool_calls) n += estimateTokens(JSON.stringify(x.tool_calls));
    return n;
  }
  function charOf(x) {
    var n = x && x.content ? x.content.length : 0;
    if (x && x.tool_calls) n += JSON.stringify(x.tool_calls).length;
    return n;
  }
  // tools 定义本身也占上下文，先从 token 预算里扣掉
  var toolsTokens = 0;
  if (Array.isArray(body.tools) && body.tools.length) {
    try { toolsTokens = estimateTokens(JSON.stringify(body.tools)); } catch (err) { toolsTokens = 0; }
  }
  var tokenBudget = Math.max(10000, MAX_INPUT_TOKENS - toolsTokens);
  var usedTok = 0;
  var usedChars = 0;
  for (var s = 0; s < sysMsgs.length; s++) { usedTok += tokenOf(sysMsgs[s]); usedChars += charOf(sysMsgs[s]); }
  if (firstUser) { usedTok += tokenOf(firstUser); usedChars += charOf(firstUser); }
  var picked = [];
  var limit = Math.max(0, MAX_MESSAGES - sysMsgs.length - (firstUser ? 1 : 0));
  for (var j = rest.length - 1; j >= 0 && picked.length < limit; j--) {
    var tk = tokenOf(rest[j]);
    var ch = charOf(rest[j]);
    // 预算不够就停；但至少要带上最新的一条（picked 为空时仍放行）
    if (picked.length && (usedTok + tk > tokenBudget || usedChars + ch > MAX_TOTAL_CHARS)) break;
    picked.unshift(rest[j]);
    usedTok += tk;
    usedChars += ch;
  }
  // 预算截断可能落在工具结果中间：去掉开头没有对应 assistant.tool_calls 的孤立 tool 消息
  while (picked.length && picked[0].role === 'tool') picked.shift();
  var out = sysMsgs;
  if (firstUser) out.push(firstUser);
  return out.concat(picked);
}

function planModelOf(requested) {
  if (process.env.AI_TEXT_MODEL) return TEXT_MODEL;
  if (requested && PLAN_TEXT_MODELS.indexOf(requested) >= 0) return requested;
  return DEFAULT_PLAN_MODEL;
}

function errorText(err) {
  return String((err && err.message) || err || '');
}

// 平台拒绝时的可执行提示
function explainError(err) {
  var msg = errorText(err);
  if (msg.indexOf('AI_CHANNEL_NOT_ALLOWED') >= 0 || msg.indexOf('仅支持小程序 SDK') >= 0) {
    return '成长计划额度只允许「小程序来源」调用。请确认网关已拿到小程序用户凭证（打开一次小程序即可），'
      + '或把「我的 → 接口设置 → AI 访问凭证」复制出来作为 API Key 填进客户端。';
  }
  if (/expired|过期|unauthor|401/i.test(msg)) {
    return '小程序用户凭证已失效：请打开一次小程序（我的 → 接口设置 → AI 访问凭证）刷新后再试。原始信息：' + msg;
  }
  if (/status code 429|429001|rate limit|限流/i.test(msg)) {
    return '上游模型限流了（429 RPM）：请求太频繁，请降低频率、等 2–3 分钟再试。原始信息：' + msg;
  }
  if (msg.indexOf('access token') >= 0 || msg.indexOf('用户身份') >= 0) {
    return '缺少小程序用户身份：请从小程序发起调用，或在请求里带上小程序用户凭证。';
  }
  return msg;
}

// 这个错误是否值得换下一个分组再试
function shouldTryNextGroup(err) {
  var msg = errorText(err);
  return msg.indexOf('AI_CHANNEL_NOT_ALLOWED') >= 0
    || msg.indexOf('仅支持小程序 SDK') >= 0
    || msg.indexOf('not enabled') >= 0
    || msg.indexOf('未启用') >= 0
    || msg.indexOf('ModelNotFound') >= 0
    || msg.indexOf('not found') >= 0;
}

// ---------- 响应体 ----------
// OpenAI 的 tool_calls 结构：只保留 id / type / function{name, arguments}
function normalizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || !toolCalls.length) return null;
  return toolCalls.map(function (tc) {
    var fn = (tc && tc.function) || {};
    return {
      id: String((tc && tc.id) || ('call_' + Math.random().toString(36).slice(2, 10))),
      type: (tc && tc.type) || 'function',
      function: {
        name: String(fn.name || ''),
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {})
      }
    };
  });
}

function chatCompletion(model, text, usage, toolCalls, finishReason) {
  var calls = normalizeToolCalls(toolCalls);
  var message = { role: 'assistant', content: text || '' };
  if (calls) message.tool_calls = calls;
  return {
    id: 'chatcmpl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [{
      index: 0,
      message: message,
      finish_reason: finishReason || (calls ? 'tool_calls' : 'stop')
    }],
    usage: {
      prompt_tokens: (usage && usage.prompt_tokens) || 0,
      completion_tokens: (usage && usage.completion_tokens) || 0,
      total_tokens: (usage && usage.total_tokens) || 0
    }
  };
}

function chunkPayload(id, created, model, delta, finishReason, usage) {
  var chunk = {
    id: id,
    object: 'chat.completion.chunk',
    created: created,
    model: model,
    choices: [{ index: 0, delta: delta, finish_reason: finishReason }]
  };
  if (usage) {
    chunk.usage = {
      prompt_tokens: usage.prompt_tokens || 0,
      completion_tokens: usage.completion_tokens || 0,
      total_tokens: usage.total_tokens || 0
    };
  }
  return chunk;
}

// ---------- 处理器 ----------
async function handleChat(req, res, body, userToken) {
  var messages = normalizeMessages(body);
  if (!messages.length) {
    sendError(res, 400, '没有可用的提示词', 'invalid_request_error', 'missing_prompt');
    return;
  }
  var model = planModelOf(body.model);
  var token = readUserToken(body, req, userToken);
  var app = makeApp(token);
  var ai = app.ai();
  var groups = token ? USER_TEXT_GROUPS : ADMIN_TEXT_GROUPS;

  // tool calling：把客户端的 tools / tool_choice 原样透传给模型；
  // maxSteps=1 表示只让模型产出 tool_calls（由客户端执行工具），不让 SDK 自己去执行
  var modelInput = { model: model, messages: messages };
  if (Array.isArray(body.tools) && body.tools.length) {
    modelInput.tools = body.tools;
    modelInput.maxSteps = 1;
    if (body.tool_choice !== undefined) modelInput.tool_choice = body.tool_choice;
  }

  if (!body.stream) {
    var lastErr = null;
    for (var gi = 0; gi < groups.length; gi++) {
      try {
        var result = await ai.createModel(groups[gi]).generateText(modelInput);
        var usedUsage = result.usage || {};
        var rawChoice = result.rawResponses && result.rawResponses[0]
          && result.rawResponses[0].choices && result.rawResponses[0].choices[0];
        var lastMsg = result.messages && result.messages[result.messages.length - 1];
        var toolCalls = (rawChoice && rawChoice.message && rawChoice.message.tool_calls)
          || (lastMsg && lastMsg.tool_calls) || null;
        var finishReason = (rawChoice && rawChoice.finish_reason)
          || (toolCalls && toolCalls.length ? 'tool_calls' : 'stop');
        // 只记用量，不记提示词与生成内容
        console.log('[aiProxyHttp] chat ok:', JSON.stringify({
          group: groups[gi], model: model, total_tokens: usedUsage.total_tokens || 0,
          finish: finishReason, tool_calls: toolCalls ? toolCalls.length : 0
        }));
        sendJson(res, 200, chatCompletion(model, result.text || '', usedUsage, toolCalls, finishReason));
        return;
      } catch (err) {
        lastErr = err;
        if (!shouldTryNextGroup(err)) break;
      }
    }
    sendError(res, 502, explainError(lastErr), 'api_error', 'upstream_error');
    return;
  }

  // SSE 流式：先建立流，再开写响应头，避免出错时只吐一个空流
  var stream = null;
  var lastErr = null;
  var streamGroup = '';
  for (var gi = 0; gi < groups.length; gi++) {
    try {
      stream = await ai.createModel(groups[gi]).streamText(modelInput);
      streamGroup = groups[gi];
      break;
    } catch (err) {
      lastErr = err;
      if (!shouldTryNextGroup(err)) break;
    }
  }
  if (!stream) {
    sendError(res, 502, explainError(lastErr), 'api_error', 'upstream_error');
    return;
  }

  var id = 'chatcmpl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  var created = Math.floor(Date.now() / 1000);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  function write(payload) {
    res.write('data: ' + JSON.stringify(payload) + '\n\n');
  }
  write(chunkPayload(id, created, model, { role: 'assistant' }, null));

  var lastFinish = null;
  try {
    // 用 dataStream 而不是 textStream：既要 content 增量，也要 tool_calls 增量
    for await (var chunk of stream.dataStream) {
      var c = chunk && chunk.choices && chunk.choices[0];
      if (!c) continue;
      var d = c.delta || {};
      var deltaOut = {};
      var hasDelta = false;
      if (typeof d.content === 'string' && d.content) {
        deltaOut.content = d.content;
        hasDelta = true;
      }
      if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
        deltaOut.tool_calls = d.tool_calls;
        hasDelta = true;
      }
      if (hasDelta) write(chunkPayload(id, created, model, deltaOut, null));
      if (c.finish_reason) lastFinish = c.finish_reason;
    }
  } catch (err) {
    // 流中途失败：给一个明确的错误事件，再正常收尾（客户端才不会卡在没有 finish_reason 上）
    write({ error: { message: errorText(err), type: 'api_error', code: 'upstream_error' } });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  var usage = null;
  try { usage = await stream.usage; } catch (err) { usage = null; }
  console.log('[aiProxyHttp] stream ok:', JSON.stringify({
    group: streamGroup, model: model, total_tokens: (usage && usage.total_tokens) || 0,
    finish: lastFinish || 'stop'
  }));
  write(chunkPayload(id, created, model, {}, lastFinish || 'stop', usage));
  res.write('data: [DONE]\n\n');
  res.end();
}

async function handleImage(req, res, body, userToken) {
  var prompt = String(body.prompt || '').trim();
  if (!prompt) {
    sendError(res, 400, '没有图片描述', 'invalid_request_error', 'missing_prompt');
    return;
  }
  var token = readUserToken(body, req, userToken);
  var app = makeApp(token);
  var groups = token ? USER_IMAGE_GROUPS : ADMIN_IMAGE_GROUPS;
  var imageInput = {
    model: IMAGE_MODEL,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt.slice(0, MAX_PROMPT_LENGTH) }] }]
  };
  // OpenAI 客户端常带 size（如 1024x1024）；hy-image-v3.5-preview 支持 "${宽}x${高}"
  var size = typeof body.size === 'string' ? body.size.trim() : '';
  if (/^\d{2,4}x\d{2,4}$/.test(size)) imageInput.size = size;
  var result = null;
  var lastErr = null;
  var usedGroup = '';
  for (var gi = 0; gi < groups.length; gi++) {
    try {
      result = await app.ai().createImageModel(groups[gi]).generateImage(imageInput);
      usedGroup = groups[gi];
      console.log('[aiProxyHttp] image ok:', JSON.stringify({ group: usedGroup, model: IMAGE_MODEL }));
      break;
    } catch (err) {
      lastErr = err;
      if (!shouldTryNextGroup(err)) break;
    }
  }
  if (!result) {
    sendError(res, 502, explainError(lastErr), 'api_error', 'upstream_error');
    return;
  }
  // cloudbase 分组的 hy-image-v3.5-preview 返回：choices[0].delta.image.url（有效期 12 小时）；
  // 其它分组/旧 SDK 可能仍是 data[0].url，两种都兼容
  var url = '';
  var revised = '';
  var choice = result.choices && result.choices[0];
  if (choice) {
    if (choice.delta && choice.delta.image && choice.delta.image.url) url = String(choice.delta.image.url);
    else if (choice.message && choice.message.image && choice.message.image.url) url = String(choice.message.image.url);
  }
  if (!url && result.data && result.data[0] && result.data[0].url) {
    url = String(result.data[0].url);
    revised = result.data[0].revised_prompt || '';
  }
  if (!url) {
    console.warn('[aiProxyHttp] image no url:', JSON.stringify({ group: usedGroup, model: IMAGE_MODEL, finish: (choice && choice.finish_reason) || null }));
    sendError(res, 502, '图片生成失败：上游没有返回图片地址', 'api_error', 'upstream_error');
    return;
  }
  sendJson(res, 200, {
    created: Math.floor(Date.now() / 1000),
    model: IMAGE_MODEL,
    data: [{ url: url, revised_prompt: revised }]
  });
}

function handleModels(res) {
  var created = Math.floor(Date.now() / 1000);
  sendJson(res, 200, {
    object: 'list',
    data: MODEL_CATALOG.map(function (item) {
      return { id: item.id, object: 'model', created: created, owned_by: item.owned_by };
    })
  });
}

// ---------- HTTP 服务 ----------
var server = http.createServer(async function (req, res) {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    var url = new URL(req.url || '/', 'http://127.0.0.1');
    var pathname = url.pathname;

    var presented = readApiKey(req);
    var isGatewayKey = !!(PROXY_API_KEY && presented && presented === PROXY_API_KEY);
    var userToken = '';
    if (presented) {
      if (isGatewayKey) {
        userToken = '';
      } else if (presented.indexOf('ey') === 0) {
        userToken = presented;
      } else {
        sendError(res, 401, 'API Key 无效，请使用服务 API Key 或小程序用户凭证', 'authentication_error', 'invalid_api_key');
        return;
      }
    } else if (PROXY_API_KEY) {
      sendError(res, 401, '缺少 API Key，请带上 X-Api-Key 请求头', 'authentication_error', 'invalid_api_key');
      return;
    }

    if (req.method === 'GET' && pathname.indexOf('/models') >= 0) {
      handleModels(res);
      return;
    }

    if (req.method !== 'POST') {
      sendError(res, 405, '不支持的请求方法', 'invalid_request_error', 'method_not_allowed');
      return;
    }

    // 服务 Key 模式：取小程序最新上报的用户凭证；没有/过期就给出明确提示
    if (isGatewayKey) {
      var stored = await loadStoredToken();
      if (!stored) {
        sendError(res, 503, '网关还没有可用的用户凭证：请先打开一次小程序（我的 → 接口设置 → AI 访问凭证），凭证会自动上报', 'api_error', 'no_user_token');
        return;
      }
      var expiry = readJwtExpiry(stored);
      if (expiry && expiry < Date.now()) {
        sendError(res, 401, '小程序用户凭证已过期：请打开一次小程序（我的 → 接口设置 → AI 访问凭证）刷新后再试', 'authentication_error', 'user_token_expired');
        return;
      }
      userToken = stored;
    } else if (userToken) {
      var directExpiry = readJwtExpiry(userToken);
      if (directExpiry && directExpiry < Date.now()) {
        sendError(res, 401, '小程序用户凭证已过期：请重新从「我的 → 接口设置 → AI 访问凭证」复制', 'authentication_error', 'user_token_expired');
        return;
      }
    }

    var body;
    try {
      body = await readBody(req);
    } catch (err) {
      sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error', 'invalid_body');
      return;
    }

    if (pathname.indexOf('/chat/completions') >= 0 || body.action === 'chat' || body.messages) {
      await handleChat(req, res, body, userToken);
      return;
    }
    if (pathname.indexOf('/images/generations') >= 0 || body.action === 'image') {
      await handleImage(req, res, body, userToken);
      return;
    }
    sendError(res, 404, 'Not Found', 'invalid_request_error', 'not_found');
  } catch (err) {
    console.error('[aiProxyHttp] 调用失败:', errorText(err));
    if (!res.headersSent) {
      sendError(res, 500, errorText(err) || 'AI 调用失败', 'api_error', 'internal_error');
    } else {
      try { res.end(); } catch (e) { /* ignore */ }
    }
  }
});

server.listen(9000);
console.log('[aiProxyHttp] listening on 9000');
