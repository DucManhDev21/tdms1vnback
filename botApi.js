// botApi.js - Bot Telegram gọi /api/bot/orders.
// Không cần liên kết web: khách được định danh bằng Telegram ID (tài khoản tg_<id>).
// Nếu sau này khách liên kết web, số dư và đơn được chuyển sang tài khoản web (xử lý trong bot).
const express = require('express');
const crypto = require('crypto');
const orderRouter = require('./order');

const router = express.Router();
const SECRET = () => String(process.env.BOT_API_SECRET || '').trim();

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Chẩn đoán: GET trả 405 (route tồn tại, chỉ nhận POST)
router.get('/bot/orders', (req, res) => res.status(405).json({ error: 'Use POST /api/bot/orders' }));

// Lấy hoặc tạo tài khoản theo Telegram ID
async function resolveBotUid(db, admin, telegramId, username) {
  const linked = await db.collection('users').where('telegramChatId', '==', telegramId).limit(1).get();
  if (!linked.empty) return linked.docs[0].id;
  const uid = `tg_${telegramId}`;
  const ref = db.collection('users').doc(uid);
  await db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists) {
      tx.set(ref, { uid, balance: 0, telegramChatId: telegramId, username: username || '', telegramOnly: true,
        createdAt: admin.firestore.FieldValue.serverTimestamp() });
    } else if (!(s.data() || {}).telegramChatId) {
      tx.update(ref, { telegramChatId: telegramId });
    }
  });
  return uid;
}

router.post('/bot/orders', express.json(), async (req, res, next) => {
  const db = req.app.locals.db, adm = req.app.locals.admin;
  if (!SECRET() || !safeEqual(req.get('x-bot-secret'), SECRET())) return res.status(403).json({ error: 'Forbidden' });
  try {
    const telegramId = String(req.body?.telegramId || '');
    if (!/^\d+$/.test(telegramId)) return res.status(400).json({ error: 'Thiếu telegramId' });
    const uid = await resolveBotUid(db, adm, telegramId, String(req.body?.username || ''));
    const u = await db.collection('users').doc(uid).get();
    if ((u.data() || {}).isBanned) return res.status(403).json({ error: 'Tài khoản đang bị khóa' });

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
module.exports.resolveBotUid = resolveBotUid;
