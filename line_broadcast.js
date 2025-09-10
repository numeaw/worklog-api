// line_broadcast.js
const axios = require('axios');

const token = process.env.LINE_CHANNEL_ACCESS_TOKEN; // ใส่ใน .env
if (!token) console.warn('LINE_CHANNEL_ACCESS_TOKEN is missing');

// ✅ ฟังก์ชันคืน headers ถูกต้อง
function getHeaders() {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  };
}

async function broadcast(text) {
  const url = 'https://api.line.me/v2/bot/message/broadcast';
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  };
  const body = { messages: [{ type: 'text', text }] };
  const res = await axios.post(url, body, { headers });
  return res.data;
}

// ✅ push ถึง userId เดียว
async function pushTo(userId, text) {
  const url = 'https://api.line.me/v2/bot/message/push';
  const body = { to: userId, messages: [{ type: 'text', text }] };
  try {
    const res = await axios.post(url, body, { headers: headers() });
    return res.data;
  } catch (e) {
    throw formatAxiosError(e);
  }
}

// ✅ แก้ให้ใช้ getHeaders() ไม่พัง
async function getProfile(userId) {
  const url = `https://api.line.me/v2/bot/profile/${userId}`;
  try {
    const res = await axios.get(url, { headers: getHeaders() });
    return res.data;
  } catch (e) {
    throw formatAxiosError(e);
  }
}

function formatAxiosError(e) {
  const status = e?.response?.status;
  const data = e?.response?.data;
  const msg = e?.message;
  return new Error(JSON.stringify({ status, data, msg }));
}

module.exports = { broadcast, pushTo, getProfile };