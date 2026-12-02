// Bảo trì theo mục và toàn web. Lưu tại Firestore: config/maintenance
const { vnNow } = require('./adminNotify');

const KEYS = {
  'caweb': 'Toàn bộ website',
  'nap-tien': 'Nạp tiền',
  'dat-hang': 'Đặt hàng',
  'don-hang': 'Đơn hàng đã đặt',
  'bien-dong': 'Biến động số dư',
  'lich-su-nap': 'Lịch sử nạp tiền',
  'kho-voucher': 'Kho voucher',
  'nhiem-vu': 'Nhiệm vụ',
  'giftcode': 'Giftcode',
  'tai-khoan': 'Tài khoản',
  'thong-bao': 'Thông báo',
  'lien-he': 'Liên hệ',
};

// API nào thuộc mục nào (đường dẫn sau /api)
const API_PREFIXES = {
  'nap-tien': ['/card', '/deposits'],
  'dat-hang': ['/orders'],
  'don-hang': ['/orders'],
  'bien-dong': ['/balance-logs'],
  'lich-su-nap': ['/deposits'],
  'kho-voucher': ['/vouchers', '/user-vouchers'],
  'nhiem-vu': ['/tasks', '/key'],
  'giftcode': ['/giftcode'],
  'tai-khoan': ['/account'],
  'thong-bao': ['/notifications'],
};

let cache = { at: 0, data: {} };

async function getMaintenance(db) {
  if (Date.now() - cache.at < 15000) return cache.data;
  const snap = await db.collection('config').doc('maintenance').get();
  cache = { at: Date.now(), data: snap.exists ? snap.data() : {} };
  return cache.data;
}

function isKnownKey(key) {
  return Object.prototype.hasOwnProperty.call(KEYS, key);
}

async function setMaintenance(db, key, on, reason, by) {
  const value = on
    ? { on: true, reason: String(reason || '').slice(0, 300), since: vnNow(), by: String(by || '') }
    : { on: false };
  await db.collection('config').doc('maintenance').set({ [key]: value }, { merge: true });
  cache.at = 0;
  return value;
}

// Các mục đang bị chặn với một đường dẫn API
function apiBlockKeys(path) {
  const out = [];
  for (const [key, prefixes] of Object.entries(API_PREFIXES)) {
    if (prefixes.some(p => path === p || path.startsWith(p + '/') || path.startsWith(p + '?'))) out.push(key);
  }
  return out;
}

module.exports = { KEYS, isKnownKey, getMaintenance, setMaintenance, apiBlockKeys };
