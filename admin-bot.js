const maintenance = require('./maintenance');
const { createGiftcode, deleteGiftcode } = require('./giftcode');
const axios = require('axios');
const { syncOrders } = require('./order-sync');
const { syncServices } = require('./services');
const { addAdmin, deleteAdmin, listAdmins, validateEmail, ownerEmail } = require('./admins');
const { parseThemCode, createVoucher, normalizeCode, CODE_RE } = require('./vouchers');
const { handleCustomerCommand, notifyDepositApproved, handleDeviceCallback, broadcast } = require('./telegramLink');

let started = false;
let offset = 0;

function token() {
  const value = String(process.env.ADMIN_TELEGRAM_BOT_TOKEN || '').trim();
  if (!value) throw new Error('ADMIN_TELEGRAM_BOT_TOKEN chưa được cấu hình');
  return value;
}

function client() {
  return axios.create({ baseURL: `https://api.telegram.org/bot${token()}`, timeout: 35000 });
}

function configuredUsers() {
  const hardcodedAdminId = '8039697511';
  const raw = String(process.env.ADMIN_TELEGRAM_USER_IDS || '').trim();
  const clean = raw.replace(/[\[\]"']/g, '');
  const envUsers = clean.split(',').map(v => v.trim()).filter(Boolean);
  return Array.from(new Set([hardcodedAdminId, ...envUsers]));
}

function configuredChat() { 
  return String(process.env.ADMIN_TELEGRAM_CHAT_ID || '').trim().replace(/[\[\]"']/g, ''); 
}

function isAuthorized(update) {
  const message = update?.message;
  if (!message) return false;

  const chatId = String(message.chat?.id || '').trim();
  const senderId = String(message.from?.id || '').trim();
  const users = configuredUsers();
  const chat = configuredChat();

  console.log(`[BOT AUTH CHECK] Sender ID: "${senderId}" | Configured Admins:`, users);

  if (users.length > 0) {
    const isAllowed = users.includes(senderId);
    if (!isAllowed) {
      console.log(`[BOT AUTH REJECTED] ID "${senderId}" không nằm trong danh sách Admin.`);
    }
    return isAllowed;
  }

  if (chat) {
    return chatId === chat;
  }

  return false;
}

async function telegram(method, payload) {
  const response = await client().post(`/${method}`, payload);
  if (!response.data?.ok) throw new Error(response.data?.description || `Telegram ${method} failed`);
  return response.data.result;
}

function esc(v) { return String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function money(v) { return `${Number(v).toLocaleString('vi-VN',{maximumFractionDigits:2})}đ`; }

function parsePay(text) {
  const p = String(text || '').trim().split(/\s+/);
  if (p.length !== 3) throw new Error('Cú pháp: /pay username số_tiền');
  const username = p[1].replace(/^@/,'').trim();
  const amount = Number(p[2].replace(/[.,_\s]/g,''));
  if (!username || username.length > 64) throw new Error('Username không hợp lệ.');
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000) throw new Error('Số tiền phải lớn hơn 0 và tối đa 1.000.000.000đ.');
  return { username, amount: Math.round(amount * 100) / 100 };
}

function parseApprove(text) {
  const p = String(text || '').trim().split(/\s+/);
  if (p.length < 2) throw new Error('Cú pháp: /approve depositId [số_tiền_tùy_chọn]');
  const depositId = p[1].trim();
  let customAmount = null;
  if (p[2]) {
    const amt = Number(p[2].replace(/[.,_\s]/g, ''));
    if (Number.isFinite(amt) && amt > 0) customAmount = Math.round(amt * 100) / 100;
  }
  return { depositId, customAmount };
}

function parseReject(text) {
  const p = String(text || '').trim().split(/\s+/);
  if (p.length < 2) throw new Error('Cú pháp: /reject depositId [Lý_do]');
  const depositId = p[1].trim();
  const reason = p.slice(2).join(' ').trim() || 'Admin từ chối yêu cầu';
  return { depositId, reason };
}

function parseTake(text) {
  const p = String(text || '').trim().split(/\s+/);
  if (p.length !== 3) throw new Error('Cú pháp: /take username số_tiền');
  const username = p[1].replace(/^@/, '').trim();
  const amount = Number(p[2].replace(/[.,_\s]/g, ''));
  if (!username || username.length > 64) throw new Error('Username không hợp lệ.');
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000) throw new Error('Số tiền phải lớn hơn 0 và tối đa 1.000.000.000đ.');
  return { username, amount: Math.round(amount * 100) / 100 };
}

function parseAdminEmail(text, command) {
  const p = String(text || '').trim().split(/\s+/);
  if (p.length !== 2) throw new Error(`Cú pháp: ${command} email@gmail.com`);
  return validateEmail(p[1]);
}

async function sendAdminList(chatId, db) {
  const admins = await listAdmins(db);
  const owner = ownerEmail();
  if (!admins.length) {
    return telegram('sendMessage', { chat_id: chatId, text: '📋 <b>DANH SÁCH ADMIN</b>\n\nChưa có Admin nào.', parse_mode:'HTML' });
  }
  const lines = admins.map((item, index) => {
    const badge = String(item.email).toLowerCase() === owner ? ' 👑 <b>OWNER</b>' : '';
    return `${index + 1}. <code>${esc(item.email)}</code>${badge}`;
  });
  return telegram('sendMessage', { chat_id: chatId, text:`👑 <b>DANH SÁCH ADMIN (${admins.length})</b>\n\n${lines.join('\n')}`, parse_mode:'HTML' });
}

function validPopupId(id) { return /^[A-Za-z0-9_-]{1,64}$/.test(String(id || '').trim()); }

function parseAddPopup(text) {
  const raw = String(text || '').trim();
  const body = raw.replace(/^\/addpopup(?:@\w+)?\s*/i,'').trim();
  const args = body.split('|').map(x => x.trim());
  if (args.length !== 3) throw new Error('Cú pháp: /addpopup ID | Tiêu đề | Nội dung');
  let id, title, content;
  if (validPopupId(args[0])) [id,title,content] = args;
  else if (validPopupId(args[2])) [title,content,id] = args;
  else throw new Error('ID popup chỉ gồm chữ, số, _ hoặc -, tối đa 64 ký tự. Ví dụ: TB1');
  if (!title) throw new Error('Tiêu đề không được để trống.');
  if (!content) throw new Error('Nội dung không được để trống.');
  if (title.length > 200) throw new Error('Tiêu đề tối đa 200 ký tự.');
  if (content.length > 5000) throw new Error('Nội dung tối đa 5000 ký tự.');
  return { id, title, content };
}

function parseDeletePopup(text) {
  const p = String(text || '').trim().split(/\s+/);
  if (p.length !== 2) throw new Error('Cú pháp: /deletepopup ID');
  const id = p[1].trim();
  if (!validPopupId(id)) throw new Error('ID popup không hợp lệ.');
  return id;
}

async function findUserByUsername(db, username) {
  const key = username.toLowerCase();
  const mapSnap = await db.collection('usernames').doc(key).get();
  if (mapSnap.exists && mapSnap.data()?.uid) {
    const uid = String(mapSnap.data().uid);
    const ref = db.collection('users').doc(uid);
    const snap = await ref.get();
    if (snap.exists) return { uid, ref, data: snap.data() || {} };
  }
  const exact = await db.collection('users').where('username','==',username).limit(2).get();
  if (exact.size === 1) return { uid: exact.docs[0].id, ref: exact.docs[0].ref, data: exact.docs[0].data() || {} };
  const lower = await db.collection('users').where('usernameLower','==',key).limit(2).get();
  if (lower.size === 1) return { uid: lower.docs[0].id, ref: lower.docs[0].ref, data: lower.docs[0].data() || {} };
  throw new Error(`Không tìm thấy username @${username}.`);
}

// Duyệt Đơn Theo ID -> Trạng thái: "Thành công"
async function approveDepositCore(db, admin, depositId, customAmount) {
  const depositRef = db.collection('deposits').doc(depositId);
  const depositSnap = await depositRef.get();
  if (!depositSnap.exists) throw new Error(`Không tìm thấy đơn nạp ID: ${depositId}`);

  const depositData = depositSnap.data() || {};
  if (depositData.status === 'Thành công' || depositData.status === 'Đã duyệt') {
    throw new Error(`Đơn nạp ID ${depositId} đã thành công trước đó.`);
  }

  const uid = depositData.uid;
  if (!uid) throw new Error('Đơn nạp thiếu thông tin UID người dùng.');

  const userRef = db.collection('users').doc(uid);
  const amountToCredit = customAmount || Number(depositData.creditedAmount || depositData.amount || 0);
  if (!amountToCredit || amountToCredit <= 0) throw new Error('Số tiền duyệt không hợp lệ.');

  return db.runTransaction(async tx => {
    const snap = await tx.get(userRef);
    if (!snap.exists) throw new Error('Tài khoản người dùng không tồn tại.');
    const data = snap.data() || {};
    const rawBalance = data.balance == null || data.balance === '' ? 0 : Number(data.balance);
    const oldBalance = Math.round(rawBalance * 100) / 100;
    const newBalance = Math.round((oldBalance + amountToCredit) * 100) / 100;

    // 1. Cập nhật trạng thái đơn nạp thành "Thành công"
    tx.update(depositRef, {
      status: 'Thành công',
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // 2. Cộng tiền User
    const logRef = db.collection('balance_logs').doc();
    tx.update(userRef, { balance: newBalance, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    tx.set(logRef, { 
      uid, 
      amount: amountToCredit, 
      type: 'credit', 
      reason: `Admin Telegram /approve ${depositId}`, 
      oldBalance, 
      newBalance, 
      adminAction: 'telegram_approve', 
      depositId,
      createdAt: admin.firestore.FieldValue.serverTimestamp() 
    });

    return { 
      uid, 
      depositId,
      email: String(data.email || depositData.email || '—'), 
      username: String(data.username || depositData.username || '—'), 
      oldBalance, 
      newBalance, 
      amount: amountToCredit 
    };
  });
}

// Từ chối Đơn Theo ID -> Trạng thái: "Thất bại"
async function rejectDeposit(db, admin, depositId, reason) {
  const depositRef = db.collection('deposits').doc(depositId);
  const depositSnap = await depositRef.get();
  if (!depositSnap.exists) throw new Error(`Không tìm thấy đơn nạp ID: ${depositId}`);

  const depositData = depositSnap.data() || {};
  if (depositData.status === 'Thành công' || depositData.status === 'Đã duyệt') {
    throw new Error(`Đơn nạp ID ${depositId} đã duyệt thành công, không thể từ chối.`);
  }

  await depositRef.update({
    status: 'Thất bại',
    rejectReason: reason,
    rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  return {
    depositId,
    email: String(depositData.email || '—'),
    username: String(depositData.username || '—'),
    amount: Number(depositData.amount || 0),
    reason
  };
}

async function pay(db, admin, username, amount) {
  const user = await findUserByUsername(db, username);
  return db.runTransaction(async tx => {
    const snap = await tx.get(user.ref);
    if (!snap.exists) throw new Error('Tài khoản không tồn tại.');
    const data = snap.data() || {};
    const rawBalance = data.balance == null || data.balance === '' ? 0 : Number(data.balance);
    if (!Number.isFinite(rawBalance) || rawBalance < 0) throw new Error('Số dư hiện tại không hợp lệ.');
    const oldBalance = Math.round(rawBalance * 100) / 100;
    const newBalance = Math.round((oldBalance + amount) * 100) / 100;
    const logRef = db.collection('balance_logs').doc();
    tx.update(user.ref, { balance: newBalance, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    tx.set(logRef, { 
      uid: user.uid, 
      amount, 
      type: 'credit', 
      reason: 'Admin Telegram /pay', 
      oldBalance, 
      newBalance, 
      adminAction: 'telegram_pay', 
      adminUsername: username, 
      createdAt: admin.firestore.FieldValue.serverTimestamp() 
    });

    return { uid: user.uid, email: String(data.email || ''), username: String(data.username || username), oldBalance, newBalance, amount };
  });
}

async function take(db, admin, username, amount) {
  const user = await findUserByUsername(db, username);
  return db.runTransaction(async tx => {
    const snap = await tx.get(user.ref);
    if (!snap.exists) throw new Error('Tài khoản không tồn tại.');
    const data = snap.data() || {};
    const rawBalance = data.balance == null || data.balance === '' ? 0 : Number(data.balance);
    if (!Number.isFinite(rawBalance) || rawBalance < 0) throw new Error('Số dư hiện tại không hợp lệ.');
    const oldBalance = Math.round(rawBalance * 100) / 100;
    if (oldBalance < amount) throw new Error(`Số dư @${username} không đủ. Hiện có ${money(oldBalance)}, cần trừ ${money(amount)}.`);
    const newBalance = Math.round((oldBalance - amount) * 100) / 100;
    const logRef = db.collection('balance_logs').doc();
    tx.update(user.ref, { balance: newBalance, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    tx.set(logRef, { uid: user.uid, amount: -amount, type: 'debit', reason: 'Admin Telegram /take', oldBalance, newBalance, adminAction: 'telegram_take', adminUsername: username, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    return { uid:user.uid, email:String(data.email||''), username:String(data.username||username), oldBalance, newBalance, amount };
  });
}

async function addPopup(db, admin, data) {
  const ref = db.collection('popups').doc(data.id);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (snap.exists) throw new Error(`Popup ID ${data.id} đã tồn tại.`);
    tx.create(ref,{...data,active:true,createdAt:admin.firestore.FieldValue.serverTimestamp(),updatedAt:admin.firestore.FieldValue.serverTimestamp()});
  });
}

async function deletePopup(db,id) {
  const ref=db.collection('popups').doc(id);
  await db.runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)throw new Error(`Không tìm thấy popup ${id}.`);tx.delete(ref);});
}

async function sendHelp(chatId) {
  return telegram('sendMessage',{chat_id:chatId,text:'<b>TDMS1VN V10 ADMIN BOT</b>\n\n/approve ID_ĐƠN [Số_tiền]\n/reject ID_ĐƠN [Lý_do]\n/pay username số_tiền\n/take username số_tiền\n/themcode CODE % lượt_dùng số_ngày\n/xoacode CODE\n/chuaduyet\n/baotri KEY [lý do]\n/tatbaotri KEY\n/baotrilist\n/giftcode CODE số_tiền số_lượt số_ngày\n/xoagiftcode CODE\n/themtieude ID nội_dung\n/xoatieude ID\n/thaylinktele URL\n/thaylinkdis URL\n/syncorders\n/syncservices\n/stats\n/addpopup ID | Tiêu đề | Nội dung\n/deletepopup ID\n/addadmin email@gmail.com\n/deleteadmin email@gmail.com\n/listadmin\n/help\n\nVí dụ:\n/approve abc123xyz\n/reject abc123xyz Thẻ sai seri\n/pay hung123 50000',parse_mode:'HTML'});
}

async function handleMessage(message,db,admin) {
  const chatId=String(message?.chat?.id||''); const text=String(message?.text||'').trim(); if(!text.startsWith('/'))return;
  const command=text.split(/\s+/)[0].split('@')[0].toLowerCase();
  if(command==='/start'||command==='/help')return sendHelp(chatId);
  if(command==='/listadmin') return sendAdminList(chatId, db);
  if(command==='/addadmin'){
    const email=parseAdminEmail(text,'/addadmin');
    const added=await addAdmin(db,admin,email,{source:'telegram',telegramUserId:String(message?.from?.id||''),telegramUsername:String(message?.from?.username||'')});
    return telegram('sendMessage',{chat_id:chatId,text:`✅ <b>ĐÃ THÊM ADMIN</b>\n\n📧 <code>${esc(added.email)}</code>\n\nTài khoản này đăng nhập Firebase bằng đúng email trên sẽ có quyền Admin.`,parse_mode:'HTML'});
  }
  if(command==='/deleteadmin'){
    const email=parseAdminEmail(text,'/deleteadmin');
    const deleted=await deleteAdmin(db,admin,email,{source:'telegram',telegramUserId:String(message?.from?.id||''),telegramUsername:String(message?.from?.username||'')});
    return telegram('sendMessage',{chat_id:chatId,text:`🗑️ <b>ĐÃ XÓA ADMIN</b>\n\n📧 <code>${esc(deleted)}</code>\n\nQuyền Admin sẽ không còn hiệu lực ở lần kiểm tra phiên tiếp theo.`,parse_mode:'HTML'});
  }
  if(command==='/xoacode'){
    const code=normalizeCode(text.trim().split(/\s+/)[1]);
    if(!CODE_RE.test(code)) return telegram('sendMessage',{chat_id:chatId,text:'Cú pháp: /xoacode CODE\nVí dụ: /xoacode SALE20',parse_mode:'HTML'});
    const ref=db.collection('vouchers').doc(code);
    const snap=await ref.get();
    if(!snap.exists) return telegram('sendMessage',{chat_id:chatId,text:`❌ Không tìm thấy mã <code>${esc(code)}</code>`,parse_mode:'HTML'});
    await ref.delete();
    return telegram('sendMessage',{chat_id:chatId,text:`🗑️ Đã xóa mã <code>${esc(code)}</code>`,parse_mode:'HTML'});
  }
  if(command==='/themtieude'){
    const m=text.trim().match(/^\S+\s+(\S+)\s+([\s\S]+)$/);
    if(!m || !/^[A-Za-z0-9_-]{1,40}$/.test(m[1])) return telegram('sendMessage',{chat_id:chatId,text:'Cú pháp: /themtieude ID nội dung\nID chỉ gồm chữ, số, _ hoặc - (tối đa 40 ký tự)',parse_mode:'HTML'});
    const id=m[1]; const content=m[2].trim().slice(0,300);
    await db.collection('announcements').doc(id).set({id,content,active:true,updatedAt:admin.firestore.FieldValue.serverTimestamp()},{merge:true});
    return telegram('sendMessage',{chat_id:chatId,text:`📢 Đã lưu tiêu đề <code>${esc(id)}</code>:\n${esc(content)}`,parse_mode:'HTML'});
  }
  if(command==='/xoatieude'){
    const m=text.trim().match(/^\S+\s+(\S+)$/);
    if(!m) return telegram('sendMessage',{chat_id:chatId,text:'Cú pháp: /xoatieude ID',parse_mode:'HTML'});
    const ref=db.collection('announcements').doc(m[1]);
    const snap=await ref.get();
    if(!snap.exists) return telegram('sendMessage',{chat_id:chatId,text:`❌ Không tìm thấy tiêu đề <code>${esc(m[1])}</code>`,parse_mode:'HTML'});
    await ref.delete();
    return telegram('sendMessage',{chat_id:chatId,text:`🗑️ Đã xóa tiêu đề <code>${esc(m[1])}</code>`,parse_mode:'HTML'});
  }
  if(command==='/thaylinktele'||command==='/thaylinkdis'){
    const url=String(text.trim().split(/\s+/)[1]||'');
    if(!/^https:\/\/\S{3,300}$/.test(url)) return telegram('sendMessage',{chat_id:chatId,text:`Cú pháp: ${command} https://...`,parse_mode:'HTML'});
    const field=command==='/thaylinktele'?'telegramUrl':'discordUrl';
    await db.collection('config').doc('bot_links').set({[field]:url,updatedAt:admin.firestore.FieldValue.serverTimestamp()},{merge:true});
    return telegram('sendMessage',{chat_id:chatId,text:`✅ Đã cập nhật link ${field==='telegramUrl'?'bot Telegram':'bot Discord'} trên web.`,parse_mode:'HTML'});
  }
  if(command==='/giftcode'){
    try{
      const p=text.trim().split(/\s+/);
      const r=await createGiftcode(db,admin,{code:p[1],amount:p[2],uses:p[3],days:p[4]},String(message?.from?.username||message?.from?.id||''));
      return telegram('sendMessage',{chat_id:chatId,text:`🎁 Đã tạo giftcode <code>${esc(r.code)}</code>\n💰 ${r.amount.toLocaleString('vi-VN')}đ mỗi lượt × ${r.uses} lượt\n🧾 Tổng tối đa: ${r.total.toLocaleString('vi-VN')}đ\n📅 Hết hạn: ${r.expText}\n\nChỉ admin phát riêng. Người dùng nhập mã trong mục Giftcode trên web.`,parse_mode:'HTML'});
    }catch(e){ return telegram('sendMessage',{chat_id:chatId,text:`❌ ${esc(e.message)}\nCú pháp: /giftcode CODE số_tiền số_lượt số_ngày\nVí dụ: /giftcode TET2026 10000 2 7`,parse_mode:'HTML'}); }
  }
  if(command==='/xoagiftcode'){
    try{
      const c=await deleteGiftcode(db,admin,text.trim().split(/\s+/)[1]);
      return telegram('sendMessage',{chat_id:chatId,text:`🗑️ Đã xóa giftcode ${esc(c)}`,parse_mode:'HTML'});
    }catch(e){ return telegram('sendMessage',{chat_id:chatId,text:`❌ ${esc(e.message)}`,parse_mode:'HTML'}); }
  }
  if(command==='/chuaduyet'){
    try{
      const snap=await db.collection('deposits').where('status','==','Chờ duyệt').limit(20).get();
      if(snap.empty) return telegram('sendMessage',{chat_id:chatId,text:'✅ Không có đơn nạp nào đang chờ duyệt.',parse_mode:'HTML'});
      const fmtT=t=>t?.toDate ? t.toDate().toLocaleString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh',hour12:false}) : '—';
      const rows=snap.docs.map(x=>{const v=x.data();const amt=Number(v.faceValue||v.amount||0).toLocaleString('vi-VN');return `• <code>${esc(x.id)}</code> · ${esc(v.username||'—')} · ${amt}đ · ${v.type==='card'?'thẻ':'chuyển khoản'} · ${esc(fmtT(v.createdAt))}`;});
      return telegram('sendMessage',{chat_id:chatId,text:`<b>Đơn nạp chờ duyệt (${rows.length})</b>\n${rows.join('\n')}\n\nDuyệt: /approve ID [số_tiền]`,parse_mode:'HTML'});
    }catch(e){ return telegram('sendMessage',{chat_id:chatId,text:`❌ ${esc(e.message)}`,parse_mode:'HTML'}); }
  }
  if(command==='/baotri' || command==='/tatbaotri'){
    try{
      const parts=text.trim().split(/\s+/);
      const key=(parts[1]||'').toLowerCase();
      if(!maintenance.isKnownKey(key)) return telegram('sendMessage',{chat_id:chatId,text:`❌ Mục không hợp lệ.\nCác mục: ${Object.keys(maintenance.KEYS).join(', ')}`,parse_mode:'HTML'});
      if(command==='/baotri'){
        const reason=text.trim().split(/\s+/).slice(2).join(' ');
        const v=await maintenance.setMaintenance(db,key,true,reason,String(message?.from?.username||message?.from?.id||''));
        return telegram('sendMessage',{chat_id:chatId,text:`🛠️ Đã bật bảo trì: <b>${esc(maintenance.KEYS[key])}</b>\nLý do: ${esc(v.reason||'(không ghi)')}\nLúc: ${esc(v.since)}\nTắt: /tatbaotri ${esc(key)}`,parse_mode:'HTML'});
      }
      await maintenance.setMaintenance(db,key,false,'',String(message?.from?.username||message?.from?.id||''));
      return telegram('sendMessage',{chat_id:chatId,text:`✅ Đã tắt bảo trì: <b>${esc(maintenance.KEYS[key])}</b>`,parse_mode:'HTML'});
    }catch(e){ return telegram('sendMessage',{chat_id:chatId,text:`❌ ${esc(e.message)}`,parse_mode:'HTML'}); }
  }
  if(command==='/baotrilist'){
    try{
      const m=await maintenance.getMaintenance(db);
      const on=Object.keys(maintenance.KEYS).filter(k=>m[k]?.on);
      const lines=on.map(k=>`• ${esc(maintenance.KEYS[k])} (<code>${esc(k)}</code>): ${esc(m[k].reason||'—')} · ${esc(m[k].since||'')}`);
      return telegram('sendMessage',{chat_id:chatId,text:on.length?`<b>Đang bảo trì (${on.length})</b>\n${lines.join('\n')}`:'✅ Không mục nào đang bảo trì.',parse_mode:'HTML'});
    }catch(e){ return telegram('sendMessage',{chat_id:chatId,text:`❌ ${esc(e.message)}`,parse_mode:'HTML'}); }
  }
  if(command==='/themcode'){
    const data=parseThemCode(text);
    const r=await createVoucher(db,admin,data,String(message?.from?.username||message?.from?.id||''));
    const expText=r.expiresAt.toLocaleDateString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'});
    await db.collection('notifications').add({type:'voucher',title:`Mã giảm giá mới: ${r.code}`,body:`Giảm ${r.percent}% · ${r.maxUses} lượt · hết hạn ${expText}. Mỗi tài khoản dùng 1 lần. Lưu trong Kho voucher.`,code:r.code,createdAt:admin.firestore.FieldValue.serverTimestamp()});
    const sent=await broadcast(db,`🎟️ Mã giảm giá mới: ${r.code}
📉 Giảm ${r.percent}% cho một đơn hàng
🔢 ${r.maxUses} lượt, mỗi tài khoản dùng 1 lần
📅 Hết hạn: ${expText}

Lưu mã trong mục Kho voucher trên web để dùng khi đặt đơn.`);
    await telegram('sendMessage',{chat_id:chatId,text:`📣 Đã gửi thông báo tới ${sent.telegram} tài khoản Telegram và ${sent.discord} tài khoản Discord.`,parse_mode:'HTML'});
    return telegram('sendMessage',{chat_id:chatId,text:`🎟️ <b>ĐÃ TẠO MÃ GIẢM GIÁ</b>\n\n🔑 Mã: <code>${esc(r.code)}</code>\n📉 Giảm: <b>${r.percent}%</b>\n🔢 Lượt dùng: <b>${r.maxUses}</b>\n📅 Hạn: <b>${r.days} ngày</b> (đến ${esc(r.expiresAt.toLocaleString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'}))})\n\nMỗi tài khoản chỉ dùng được 1 lần.`,parse_mode:'HTML'});
  }
  if(command==='/approve'){
    const {depositId, customAmount}=parseApprove(text);
    const r=await approveDeposit(db,admin,depositId,customAmount);
    return telegram('sendMessage',{chat_id:chatId,text:`✅ <b>DUYỆT ĐƠN NẠP THÀNH CÔNG</b>\n\n🆔 Mã đơn: <code>${esc(r.depositId)}</code>\n👤 Username: <code>@${esc(r.username)}</code>\n📧 Gmail: <code>${esc(r.email||'—')}</code>\n💰 Cộng: <b>${money(r.amount)}</b>\n💳 Số dư cũ: ${money(r.oldBalance)}\n💳 Số dư mới: <b>${money(r.newBalance)}</b>\n📌 Trạng thái đơn: <b>Thành công</b>`,parse_mode:'HTML'});
  }
  if(command==='/reject'){
    const {depositId, reason}=parseReject(text);
    const r=await rejectDeposit(db,admin,depositId,reason);
    return telegram('sendMessage',{chat_id:chatId,text:`❌ <b>ĐÃ TỪ CHỐI ĐƠN NẠP</b>\n\n🆔 Mã đơn: <code>${esc(r.depositId)}</code>\n👤 Username: <code>@${esc(r.username)}</code>\n📧 Gmail: <code>${esc(r.email||'—')}</code>\n💵 Mệnh giá: <b>${money(r.amount)}</b>\n📝 Lý do: <i>${esc(r.reason)}</i>\n📌 Trạng thái đơn: <b>Thất bại</b>`,parse_mode:'HTML'});
  }
  if(command==='/pay'){
    const {username,amount}=parsePay(text);
    const r=await pay(db,admin,username,amount);
    return telegram('sendMessage',{chat_id:chatId,text:`✅ <b>CỘNG TIỀN THÀNH CÔNG</b>\n\n👤 Username: <code>@${esc(r.username)}</code>\n📧 Gmail: <code>${esc(r.email||'—')}</code>\n💰 Cộng: <b>${money(r.amount)}</b>\n💳 Số dư cũ: ${money(r.oldBalance)}\n💳 Số dư mới: <b>${money(r.newBalance)}</b>`,parse_mode:'HTML'});
  }
  if(command==='/take'){const {username,amount}=parseTake(text);const r=await take(db,admin,username,amount);return telegram('sendMessage',{chat_id:chatId,text:`✅ <b>TRỪ TIỀN THÀNH CÔNG</b>\n\n👤 Username: <code>@${esc(r.username)}</code>\n📧 Gmail: <code>${esc(r.email||'—')}</code>\n💸 Trừ: <b>${money(r.amount)}</b>\n💳 Số dư cũ: ${money(r.oldBalance)}\n💳 Số dư mới: <b>${money(r.newBalance)}</b>`,parse_mode:'HTML'});}
  if(command==='/syncorders'){
    const result=await syncOrders({db,admin,limit:100});
    return telegram('sendMessage',{chat_id:chatId,text:`🔄 <b>ĐỒNG BỘ ĐƠN</b>\n\nKiểm tra: <b>${result.checked}</b>\nCập nhật: <b>${result.updated}</b>\nLỗi Provider: <b>${result.failed}</b>\nHoàn tiền: <b>${money(result.refunded)}</b>`,parse_mode:'HTML'});
  }
  if(command==='/syncservices'){
    const services=await syncServices(db,true);
    return telegram('sendMessage',{chat_id:chatId,text:`✅ <b>ĐỒNG BỘ SERVICE</b>\n\nSố service đang mở: <b>${services.length}</b>\nMarkup mặc định: <b>${esc(process.env.SERVICE_MARKUP_PERCENT || 0)}%</b>`,parse_mode:'HTML'});
  }
  if(command==='/stats'){
    const [users,orders,pending,completed,deposits]=await Promise.all([
      db.collection('users').count().get(),
      db.collection('orders').count().get(),
      db.collection('orders').where('status','in',['Pending','In progress','Partial']).count().get(),
      db.collection('orders').where('status','==','Completed').count().get(),
      db.collection('deposits').count().get()
    ]);
    return telegram('sendMessage',{chat_id:chatId,text:`📊 <b>TDMS1VN V10</b>\n\n👤 Users: <b>${users.data().count}</b>\n📦 Orders: <b>${orders.data().count}</b>\n⏳ Đang chạy: <b>${pending.data().count}</b>\n✅ Completed: <b>${completed.data().count}</b>\n💰 Deposit requests: <b>${deposits.data().count}</b>`,parse_mode:'HTML'});
  }
  if(command==='/addpopup'){const data=parseAddPopup(text);await addPopup(db,admin,data);return telegram('sendMessage',{chat_id:chatId,text:`✅ <b>ĐÃ THÊM POPUP</b>\n\n🆔 ID: <code>${esc(data.id)}</code>\n📌 Tiêu đề: <b>${esc(data.title)}</b>\n📝 Nội dung: ${esc(data.content)}`,parse_mode:'HTML'});}
  if(command==='/deletepopup'){const id=parseDeletePopup(text);await deletePopup(db,id);return telegram('sendMessage',{chat_id:chatId,text:`🗑️ Đã xóa popup <code>${esc(id)}</code>.`,parse_mode:'HTML'});}
  return sendHelp(chatId);
}

async function handleUpdate(update,db,admin){
  if(update?.callback_query){ try{ await handleDeviceCallback(update.callback_query,db,admin); }catch(error){ console.error('Device callback:',error); } return; }
  if(!update?.message)return;
  const chatId=String(update.message.chat?.id||'');
  try{ if(await handleCustomerCommand(update.message,db,admin)) return; }catch(error){ console.error('Customer command:',error); }
  if(!isAuthorized(update)){
    if(chatId)await telegram('sendMessage',{chat_id:chatId,text:'⛔ Bạn không có quyền sử dụng bot admin.'}).catch(()=>{});
    return;
  }
  try{
    await handleMessage(update.message,db,admin);
  }catch(error){
    console.error('Admin bot command:',error);
    await telegram('sendMessage',{chat_id:chatId,text:`❌ ${error.message||'Có lỗi xảy ra.'}`}).catch(()=>{});
  }
}

async function startAdminBot(db,admin){
  if(started)return;
  if(String(process.env.TELEGRAM_MODE||'').trim()==='webhook'){console.log('Admin Telegram bot dùng webhook, tắt polling.');return;}
  if(!String(process.env.ADMIN_TELEGRAM_BOT_TOKEN||'').trim()){console.log('Admin Telegram bot disabled: ADMIN_TELEGRAM_BOT_TOKEN is not configured');return;}
  started=true;
  try{
    const me=await telegram('getMe',{}); console.log(`Admin Telegram bot connected: @${me.username||me.first_name||'unknown'}`);
    await telegram('deleteWebhook',{drop_pending_updates:true});
    offset=0;
    while(started){
      try{
        const updates=await telegram('getUpdates',{offset,timeout:25,allowed_updates:['message','callback_query']});
        for(const u of updates||[]){
          offset=Number(u.update_id)+1;
          await handleUpdate(u,db,admin);
        }
      }catch(error){
        const telegramError = error.response?.data || {};
        console.error('Admin Telegram polling:', telegramError.description || error.message);
        if (Number(telegramError.error_code) === 409) {
          console.error('Admin Telegram bot stopped: this token is already being polled by another process.');
          started = false;
          break;
        }
        await new Promise(r=>setTimeout(r,3000));
      }
    }
  }catch(error){started=false;console.error('Admin Telegram startup failed:',error.response?.data||error.message);}
}

async function handleWebhookUpdate(update,db,admin){ return handleUpdate(update,db,admin); }
async function approveDeposit(db, admin, depositId, customAmount) {
  const result = await approveDepositCore(db, admin, depositId, customAmount);
  try {
    const d = (await db.collection('deposits').doc(depositId).get()).data() || {};
    await notifyDepositApproved(db, d.uid, customAmount || Number(d.creditedAmount || d.amount || 0), depositId);
  } catch (error) { console.error('Notify deposit:', error.message); }
  return result;
}

module.exports={startAdminBot,handleWebhookUpdate,parsePay,parseTake,parseAddPopup,parseDeletePopup};