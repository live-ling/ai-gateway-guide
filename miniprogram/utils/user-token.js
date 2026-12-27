// 小程序用户凭证：向 getUserToken 云函数取 access token
//
// 用途：把 token 交给自建服务器 / 外部 Agent，让它们转发回 aiProxy，
// 平台就会按「小程序调用云函数」这一允许来源结算成长计划额度。
//
// token 有效期较短，只在内存里缓存，不写本地存储；失效后重新取即可。
const FUNCTION_NAME = 'getUserToken';

// 复用窗口：30 分钟内不重复取
const TTL = 30 * 60 * 1000;

var cached = { token: '', time: 0 };

function getToken(force) {
  if (!wx.cloud) return Promise.resolve(null);
  if (!force && cached.token && Date.now() - cached.time < TTL) {
    return Promise.resolve(cached.token);
  }
  return wx.cloud.callFunction({
    name: FUNCTION_NAME,
    data: { save: true }
  }).then(function (res) {
    var result = res && res.result;
    if (!result || !result.ok || !result.accessToken) return null;
    cached = { token: result.accessToken, time: Date.now(), expiresAt: result.expiresAt || 0 };
    return cached.token;
  }).catch(function () {
    return null;
  });
}

function clear() {
  cached = { token: '', time: 0 };
}

module.exports = {
  FUNCTION_NAME: FUNCTION_NAME,
  getToken: getToken,
  clear: clear
};
