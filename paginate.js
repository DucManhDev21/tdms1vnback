// Phân trang danh sách: ?page=1&limit=20 (mặc định 20, tối đa 50)
function pageOf(query) {
  const page = Math.max(1, parseInt(query?.page, 10) || 1);
  const limit = Math.min(50, Math.max(5, parseInt(query?.limit, 10) || 20));
  return { page, limit };
}

function paginate(list, { page, limit }) {
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const p = Math.min(page, totalPages);
  return { items: list.slice((p - 1) * limit, p * limit), page: p, totalPages, total };
}

module.exports = { pageOf, paginate };
