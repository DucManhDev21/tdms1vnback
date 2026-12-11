// botApi.js - Bot Telegram gọi POST /api/bot/orders.
// Xác thực bằng header x-bot-secret (BOT_API_SECRET), tìm khách theo Telegram ID,
// rồi chuyển yêu cầu sang đúng luồng đặt đơn của web (order.js): kiểm tra giá, trừ tiền,
// gửi nhà cung cấp, hoàn tiền nếu lỗi.
const express = require('express');
const crypto = require('crypto');
const orderRouter = require('./order');

const router = express.Router();
const SECRET = () => String(process.env.BOT_API_SECRET || '').trim();

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

router.post('/bot/orders', express.json(), async (req, res, next) => {
  const db = req.app.locals.db;
  if (!SECRET() || !safeEqual(req.get('x-bot-secret'), SECRET())) return res.status(403).json({ error: 'Forbidden' });
  try {
    const telegramId = String(req.body?.telegramId || '');
    if (!/^\d+$/.test(telegramId)) return res.status(400).json({ error: 'Thiếu telegramId' });
    const snap = await db.collection('users').where('telegramChatId', '==', telegramId).limit(1).get();
    if (snap.empty) return res.status(400).json({ error: 'Tài khoản chưa liên kết' });
    const uid = snap.docs[0].id;
    if (snap.docs[0].data().isBanned) return res.status(403).json({ error: 'Tài khoản đang bị khóa' });

    // Đặt đơn từ bot dùng chung luồng với web
    req.botUid = uid;
    req.body = {
      serviceId: req.body.serviceId,
      link: req.body.link,
      quantity: req.body.quantity,
      voucherCode: '',
    };
    if (!req.get('Idempotency-Key')) req.headers['idempotency-key'] = `bot-${crypto.randomUUID()}`;
    req.url = '/';
    req.method = 'POST';
    return orderRouter.handle(req, res, next);
  } catch (e) {
    console.error('bot order:', e);
    return res.status(500).json({ error: 'Không tạo được đơn' });
  }
});

module.exports = router;
