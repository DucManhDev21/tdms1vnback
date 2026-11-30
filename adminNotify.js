// Gửi thông báo cho admin qua Telegram (dùng ADMIN_TELEGRAM_BOT_TOKEN và ADMIN_TELEGRAM_CHAT_ID trên service API)
const axios = require('axios');

async function notifyAdminText(text) {
  const token = String(process.env.ADMIN_TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.ADMIN_TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) return false;
  try {
    await axios.post(`https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true },
      { timeout: 10000 });
    return true;
  } catch (e) {
    console.error('notifyAdminText:', e.response?.data?.description || e.message);
    return false;
  }
}

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function vnNow() {
  return new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}

module.exports = { notifyAdminText, esc, vnNow };
