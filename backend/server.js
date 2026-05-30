// tn-bribe-map/backend/server.js
// Real SQLite database — no dummy data
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { getCoords } = require('./geocode');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DB_DIR, 'tn-civic-portal.db');

// Ensure data directory exists
fs.mkdirSync(DB_DIR, { recursive: true });

// ── SQLite Database ─────────────────────────────────────────────────
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS bribe_reports (
    id TEXT PRIMARY KEY,
    constituency TEXT NOT NULL,
    district TEXT NOT NULL,
    department TEXT NOT NULL,
    service TEXT NOT NULL,
    amount INTEGER NOT NULL,
    date TEXT NOT NULL,
    description TEXT DEFAULT '',
    office_name TEXT DEFAULT '',
    officer_name TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS civic_issues (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    constituency TEXT NOT NULL,
    district TEXT NOT NULL,
    photo_url TEXT DEFAULT '',
    lat REAL,
    lng REAL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_bribe_constituency ON bribe_reports(constituency);
  CREATE INDEX IF NOT EXISTS idx_bribe_district ON bribe_reports(district);
  CREATE INDEX IF NOT EXISTS idx_bribe_department ON bribe_reports(department);
  CREATE INDEX IF NOT EXISTS idx_bribe_created ON bribe_reports(created_at);
  CREATE INDEX IF NOT EXISTS idx_civic_constituency ON civic_issues(constituency);
  CREATE INDEX IF NOT EXISTS idx_civic_district ON civic_issues(district);
  CREATE INDEX IF NOT EXISTS idx_civic_category ON civic_issues(category);
  CREATE INDEX IF NOT EXISTS idx_civic_created ON civic_issues(created_at);
`);

// ── DB Statistics (for health check) ────────────────────────────────
function getDbStats() {
  const bribeCount = db.prepare('SELECT COUNT(*) as cnt FROM bribe_reports').get().cnt;
  const civicCount = db.prepare('SELECT COUNT(*) as cnt FROM civic_issues').get().cnt;
  return { bribe_reports: bribeCount, civic_issues: civicCount, db_path: DB_PATH, db_size_bytes: fs.statSync(DB_PATH).size };
}

// ── Helpers ─────────────────────────────────────────────────────────
function generateId(prefix) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let id = prefix + '-';
  for (let i = 0; i < 8; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
  return id;
}

function groupBy(arr, key) {
  const map = {};
  arr.forEach(item => {
    const k = item[key];
    if (!map[k]) map[k] = [];
    map[k].push(item);
  });
  return map;
}

function sum(arr, key) { return arr.reduce((s, i) => s + (key ? Number(i[key]) || 0 : Number(i) || 0), 0); }
function avg(arr, key) { return arr.length ? Math.round(sum(arr, key) / arr.length) : 0; }

// ── Validation ──────────────────────────────────────────────────────
function validateReport(body) {
  const errors = [];
  if (!body.constituency || body.constituency.trim().length < 2) errors.push('Constituency is required');
  if (!body.district || body.district.trim().length < 2) errors.push('District is required');
  if (!body.department || body.department.trim().length < 1) errors.push('Department is required');
  if (!body.service || body.service.trim().length < 2) errors.push('Service is required');
  if (!body.amount || isNaN(body.amount) || Number(body.amount) <= 0) errors.push('Valid bribe amount is required');
  if (!body.date || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) errors.push('Valid date (YYYY-MM-DD) is required');
  if (body.description && body.description.length > 2000) errors.push('Description too long');
  return errors;
}

const CIVIC_CATEGORIES = ['Potholes','Garbage','Water Leakage','Sewage Issues','Broken Streetlights','Road Damage','Traffic Signal Issues','Encroachments','Stray Animals','Other'];

function validateCivicIssue(body) {
  const errors = [];
  if (!body.category || !CIVIC_CATEGORIES.includes(body.category)) errors.push('Valid category is required');
  if (!body.constituency || body.constituency.trim().length < 2) errors.push('Constituency is required');
  if (!body.district || body.district.trim().length < 2) errors.push('District is required');
  if (!body.description || body.description.trim().length < 5) errors.push('Description is required (min 5 chars)');
  if (body.description && body.description.length > 2000) errors.push('Description too long');
  if (body.lat && (isNaN(body.lat) || body.lat < 7 || body.lat > 14)) errors.push('Invalid latitude');
  if (body.lng && (isNaN(body.lng) || body.lng < 75 || body.lng > 81)) errors.push('Invalid longitude');
  return errors;
}

// ── Middleware ───────────────────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// Rate limiting
const rateMap = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress;
    const key = ip + req.path;
    const now = Date.now();
    if (!rateMap.has(key)) rateMap.set(key, []);
    const times = rateMap.get(key).filter(t => now - t < windowMs);
    if (times.length >= max) return res.status(429).json({ error: 'Too many requests' });
    times.push(now);
    rateMap.set(key, times);
    next();
  };
}

// ── Health Check ────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  const stats = getDbStats();
  res.json({ status: 'ok', database: 'sqlite', ...stats });
});

// ═══════════════════════════════════════════════════════════════════
// BRIBE REPORTS API
// ═══════════════════════════════════════════════════════════════════

// Submit
app.post('/api/reports', rateLimit(10, 3600000), (req, res) => {
  const errors = validateReport(req.body);
  if (errors.length > 0) return res.status(400).json({ errors });

  const id = generateId('RPT');
  db.prepare(`INSERT INTO bribe_reports (id, constituency, district, department, service, amount, date, description, office_name, officer_name, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    req.body.constituency.trim(),
    req.body.district.trim(),
    req.body.department.trim(),
    req.body.service.trim(),
    Math.round(Number(req.body.amount)),
    req.body.date,
    (req.body.description || '').trim(),
    (req.body.office_name || '').trim(),
    (req.body.officer_name || '').trim(),
    new Date().toISOString()
  );
  res.status(201).json({ success: true, id, message: 'Report submitted successfully' });
});

// List
app.get('/api/reports', rateLimit(60, 60000), (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const offset = parseInt(req.query.offset) || 0;
  const all = db.prepare('SELECT * FROM bribe_reports ORDER BY created_at DESC LIMIT ? OFFSET ?').all(limit, offset);
  const total = db.prepare('SELECT COUNT(*) as cnt FROM bribe_reports').get().cnt;
  res.json({ reports: all, total, limit, offset });
});

// Single
app.get('/api/reports/:id', rateLimit(60, 60000), (req, res) => {
  const report = db.prepare('SELECT * FROM bribe_reports WHERE id = ?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  res.json(report);
});

// Stats
app.get('/api/stats', rateLimit(60, 60000), (req, res) => {
  const reports = db.prepare('SELECT * FROM bribe_reports ORDER BY created_at DESC').all();
  const stats = {
    total_reports: reports.length,
    total_amount: sum(reports, 'amount'),
    total_constituencies: new Set(reports.map(r => r.constituency)).size,
    total_departments: new Set(reports.map(r => r.department)).size
  };

  const byDept = groupBy(reports, 'department');
  const topDepartments = Object.entries(byDept)
    .map(([dept, items]) => ({ department: dept, count: items.length, total_amount: sum(items, 'amount') }))
    .sort((a, b) => b.count - a.count).slice(0, 10);

  const byConst = groupBy(reports, 'constituency');
  const topConstituencies = Object.entries(byConst)
    .map(([c, items]) => ({ constituency: c, district: items[0].district, count: items.length, total_amount: sum(items, 'amount'), avg_amount: avg(items, 'amount') }))
    .sort((a, b) => b.count - a.count).slice(0, 10);

  const recentReports = reports.slice(0, 20);

  res.json({ stats, topDepartments, topConstituencies, recentReports });
});

// Rankings
app.get('/api/rankings', rateLimit(60, 60000), (req, res) => {
  const reports = db.prepare('SELECT * FROM bribe_reports').all();
  const byConst = groupBy(reports, 'constituency');
  const all = Object.entries(byConst)
    .map(([c, items]) => ({ constituency: c, district: items[0].district, count: items.length, total_amount: sum(items, 'amount'), avg_amount: avg(items, 'amount') }))
    .sort((a, b) => b.count - a.count || b.total_amount - a.total_amount);

  res.json({ all, top10: all.slice(0, 10), bottom10: all.slice(-10).reverse(), total: all.length });
});

// Constituency detail
app.get('/api/constituency/:name', rateLimit(60, 60000), (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const reports = db.prepare('SELECT * FROM bribe_reports WHERE constituency = ? ORDER BY created_at DESC').all(name);
  if (!reports.length) return res.status(404).json({ error: 'No reports for this constituency' });

  const detail = { constituency: name, district: reports[0].district, count: reports.length, total_amount: sum(reports, 'amount'), avg_amount: avg(reports, 'amount') };

  const byDept = groupBy(reports, 'department');
  const departments = Object.entries(byDept)
    .map(([d, items]) => ({ department: d, count: items.length, total_amount: sum(items, 'amount') }))
    .sort((a, b) => b.count - a.count);

  const recent = reports.slice(0, 10)
    .map(r => ({ id: r.id, department: r.department, service: r.service, amount: r.amount, date: r.date, created_at: r.created_at }));

  res.json({ detail, departments, recent });
});

// Department analytics
app.get('/api/departments', rateLimit(60, 60000), (req, res) => {
  const reports = db.prepare('SELECT * FROM bribe_reports').all();
  const byDept = groupBy(reports, 'department');
  const departments = Object.entries(byDept)
    .map(([d, items]) => ({
      department: d,
      total_reports: items.length,
      total_amount: sum(items, 'amount'),
      avg_amount: avg(items, 'amount'),
      min_amount: Math.min(...items.map(i => i.amount)),
      max_amount: Math.max(...items.map(i => i.amount))
    }))
    .sort((a, b) => b.total_reports - a.total_reports);
  res.json({ departments });
});

// Map data
app.get('/api/map', rateLimit(60, 60000), (req, res) => {
  const reports = db.prepare('SELECT * FROM bribe_reports').all();
  const byConst = groupBy(reports, 'constituency');
  const data = Object.entries(byConst)
    .map(([c, items]) => ({ constituency: c, district: items[0].district, count: items.length, total_amount: sum(items, 'amount'), avg_amount: avg(items, 'amount') }));

  const counts = data.map(d => d.count).sort((a, b) => a - b);
  const max = counts[counts.length - 1] || 1;
  const thresholds = { green: Math.ceil(max * 0.25), yellow: Math.ceil(max * 0.50), orange: Math.ceil(max * 0.75) };

  const mapData = data.map(d => {
    let level;
    if (d.count <= thresholds.green) level = 'green';
    else if (d.count <= thresholds.yellow) level = 'yellow';
    else if (d.count <= thresholds.orange) level = 'orange';
    else level = 'red';
    return { ...d, level };
  });

  res.json({ constituencies: mapData, thresholds });
});

// Transparency scores
app.get('/api/transparency', rateLimit(60, 60000), (req, res) => {
  const reports = db.prepare('SELECT * FROM bribe_reports').all();
  const byConst = groupBy(reports, 'constituency');
  const all = Object.entries(byConst)
    .map(([c, items]) => ({ constituency: c, district: items[0].district, count: items.length, total_amount: sum(items, 'amount'), avg_amount: avg(items, 'amount') }))
    .sort((a, b) => b.count - a.count);

  if (!all.length) return res.json({ scores: [] });

  const maxReports = Math.max(...all.map(a => a.count));
  const maxAmount = Math.max(...all.map(a => a.total_amount));

  const scores = all.map((c, i) => {
    const reportScore = maxReports > 0 ? (c.count / maxReports) * 40 : 0;
    const amountScore = maxAmount > 0 ? (c.total_amount / maxAmount) * 30 : 0;
    const frequencyScore = Math.min(c.count / 10, 1) * 30;
    const totalScore = Math.round(reportScore + amountScore + frequencyScore);
    let grade;
    if (totalScore >= 80) grade = 'A';
    else if (totalScore >= 60) grade = 'B';
    else if (totalScore >= 40) grade = 'C';
    else if (totalScore >= 20) grade = 'D';
    else grade = 'F';
    return { rank: i + 1, constituency: c.constituency, district: c.district, reports: c.count, totalAmount: c.total_amount, avgAmount: c.avg_amount, score: totalScore, grade };
  });

  res.json({ scores });
});

// All Coordinates (for Google Maps)
app.get('/api/coordinates', rateLimit(60, 60000), (req, res) => {
  const reports = db.prepare('SELECT * FROM bribe_reports').all();
  const byConst = {};
  reports.forEach(r => {
    if (!byConst[r.constituency]) {
      byConst[r.constituency] = { constituency: r.constituency, district: r.district, count: 0, total_amount: 0, reports: [] };
    }
    byConst[r.constituency].count++;
    byConst[r.constituency].total_amount += r.amount;
    byConst[r.constituency].reports.push({ id: r.id, department: r.department, service: r.service, amount: r.amount, date: r.date });
  });

  const result = Object.values(byConst).map(c => {
    const coords = getCoords(c.constituency, c.district);
    return { ...c, lat: coords[0], lng: coords[1], avg_amount: Math.round(c.total_amount / c.count) };
  });

  res.json({ constituencies: result, total: result.length });
});

// Geocoding
app.get('/api/geocode/:name', rateLimit(60, 60000), (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const district = req.query.district || '';
  const coords = getCoords(name, district);
  res.json({ constituency: name, lat: coords[0], lng: coords[1] });
});

// ═══════════════════════════════════════════════════════════════════
// CIVIC ISSUES API
// ═══════════════════════════════════════════════════════════════════

// Submit
app.post('/api/civic-issues', rateLimit(10, 3600000), (req, res) => {
  const errors = validateCivicIssue(req.body);
  if (errors.length > 0) return res.status(400).json({ errors });

  const id = generateId('CVC');
  const lat = req.body.lat ? parseFloat(req.body.lat) : null;
  const lng = req.body.lng ? parseFloat(req.body.lng) : null;
  db.prepare(`INSERT INTO civic_issues (id, category, description, constituency, district, photo_url, lat, lng, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    req.body.category.trim(),
    req.body.description.trim(),
    req.body.constituency.trim(),
    req.body.district.trim(),
    (req.body.photo_url || '').trim(),
    lat,
    lng,
    new Date().toISOString()
  );
  res.status(201).json({ success: true, id, message: 'Issue reported successfully' });
});

// List
app.get('/api/civic-issues', rateLimit(60, 60000), (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const offset = parseInt(req.query.offset) || 0;
  let sql = 'SELECT * FROM civic_issues WHERE 1=1';
  const params = [];
  if (req.query.category) { sql += ' AND category = ?'; params.push(req.query.category); }
  if (req.query.district) { sql += ' AND district = ?'; params.push(req.query.district); }
  if (req.query.constituency) { sql += ' AND constituency = ?'; params.push(req.query.constituency); }
  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);
  const issues = db.prepare(sql).all(...params);
  const total = db.prepare('SELECT COUNT(*) as cnt FROM civic_issues').get().cnt;
  res.json({ issues, total, limit, offset });
});

// Single issue
app.get('/api/civic-issues/:id', rateLimit(60, 60000), (req, res) => {
  const issue = db.prepare('SELECT * FROM civic_issues WHERE id = ?').get(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Issue not found' });
  res.json(issue);
});

// Civic stats
app.get('/api/civic-stats', rateLimit(60, 60000), (req, res) => {
  const issues = db.prepare('SELECT * FROM civic_issues ORDER BY created_at DESC').all();
  const stats = {
    total_issues: issues.length,
    total_constituencies: new Set(issues.map(i => i.constituency)).size,
    total_districts: new Set(issues.map(i => i.district)).size
  };

  const byCat = groupBy(issues, 'category');
  const byCategory = Object.entries(byCat)
    .map(([cat, items]) => ({ category: cat, count: items.length }))
    .sort((a, b) => b.count - a.count);

  const byConst = groupBy(issues, 'constituency');
  const byConstituency = Object.entries(byConst)
    .map(([c, items]) => ({ constituency: c, district: items[0].district, count: items.length }))
    .sort((a, b) => b.count - a.count).slice(0, 10);

  const byDist = groupBy(issues, 'district');
  const byDistrict = Object.entries(byDist)
    .map(([d, items]) => ({ district: d, count: items.length }))
    .sort((a, b) => b.count - a.count);

  const recentIssues = issues.slice(0, 20);

  res.json({ stats, byCategory, byConstituency, byDistrict, recentIssues });
});

// Civic map data
app.get('/api/civic-map', rateLimit(60, 60000), (req, res) => {
  const issues = db.prepare('SELECT * FROM civic_issues WHERE lat IS NOT NULL AND lng IS NOT NULL').all();
  const byConst = {};
  issues.forEach(i => {
    if (!byConst[i.constituency]) {
      byConst[i.constituency] = { constituency: i.constituency, district: i.district, count: 0, lat: i.lat, lng: i.lng, categories: {} };
    }
    byConst[i.constituency].count++;
    byConst[i.constituency].categories[i.category] = (byConst[i.constituency].categories[i.category] || 0) + 1;
  });

  const data = Object.values(byConst).map(d => ({
    ...d,
    categories: Object.entries(d.categories).map(([category, count]) => ({ category, count }))
  }));

  const counts = data.map(d => d.count).sort((a, b) => a - b);
  const max = counts[counts.length - 1] || 1;
  const thresholds = { green: Math.ceil(max * 0.25), yellow: Math.ceil(max * 0.50), orange: Math.ceil(max * 0.75) };

  const mapData = data.map(d => {
    let level;
    if (d.count <= thresholds.green) level = 'green';
    else if (d.count <= thresholds.yellow) level = 'yellow';
    else if (d.count <= thresholds.orange) level = 'orange';
    else level = 'red';
    return { ...d, level };
  });

  const issueMarkers = issues.map(i => ({
    id: i.id, category: i.category, constituency: i.constituency, district: i.district,
    lat: i.lat, lng: i.lng, description: i.description.substring(0, 100), created_at: i.created_at
  }));

  res.json({ constituencies: mapData, issueMarkers, thresholds });
});

// Civic rankings
app.get('/api/civic-rankings', rateLimit(60, 60000), (req, res) => {
  const issues = db.prepare('SELECT * FROM civic_issues').all();
  const byConst = groupBy(issues, 'constituency');
  const all = Object.entries(byConst)
    .map(([c, items]) => {
      const byCat = groupBy(items, 'category');
      const topCategory = Object.entries(byCat).sort((a, b) => b[1].length - a[1].length)[0]?.[0] || '';
      return { constituency: c, district: items[0].district, count: items.length, topCategory };
    })
    .sort((a, b) => b.count - a.count);

  res.json({ all, top10: all.slice(0, 10), bottom10: all.slice(-10).reverse(), total: all.length });
});

// Constituency list (for dropdown)
app.get('/api/constituencies', rateLimit(60, 60000), (req, res) => {
  res.json({ ok: true });
});

// ── Delete all data (admin utility — requires key) ──────────────────
app.delete('/api/admin/clear-all', rateLimit(1, 60000), (req, res) => {
  const key = req.query.key;
  if (key !== process.env.ADMIN_KEY) return res.status(403).json({ error: 'Unauthorized' });
  db.prepare('DELETE FROM bribe_reports').run();
  db.prepare('DELETE FROM civic_issues').run();
  res.json({ success: true, message: 'All data cleared' });
});

// ═══════════════════════════════════════════════════════════════════
// ADMIN API — requires ?key=<ADMIN_KEY>
// ═══════════════════════════════════════════════════════════════════
const ADMIN_KEY = process.env.ADMIN_KEY || '33615ed4793d91e37869a7ae50f70cfd86fa44498c87470581a95955e2413547'; // override via env

function adminAuth(req, res, next) {
  const key = req.query.key || req.headers['x-admin-key'];
  if (key !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized — invalid admin key' });
  next();
}

// Admin login check
app.get('/api/admin/auth', (req, res) => {
  const key = req.query.key || req.headers['x-admin-key'];
  if (key !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  const stats = getDbStats();
  res.json({ success: true, admin: true, ...stats });
});

// ── Admin: List all bribe reports (paginated, with search) ──
app.get('/api/admin/bribe-reports', adminAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const offset = parseInt(req.query.offset) || 0;
  const search = (req.query.search || '').trim();
  const status = (req.query.status || '').trim();

  let sql = 'SELECT * FROM bribe_reports WHERE 1=1';
  let countSql = 'SELECT COUNT(*) as cnt FROM bribe_reports WHERE 1=1';
  const params = [];

  if (search) {
    sql += ' AND (id LIKE ? OR constituency LIKE ? OR district LIKE ? OR department LIKE ? OR service LIKE ? OR description LIKE ?)';
    countSql += ' AND (id LIKE ? OR constituency LIKE ? OR district LIKE ? OR department LIKE ? OR service LIKE ? OR description LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s, s, s);
  }

  if (status) {
    sql += ' AND status = ?';
    countSql += ' AND status = ?';
    params.push(status);
  }

  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  const reports = db.prepare(sql).all(...params, limit, offset);
  const total = db.prepare(countSql).get(...params).cnt;
  res.json({ reports, total, limit, offset });
});

// ── Admin: Update bribe report ──
app.put('/api/admin/bribe-reports/:id', adminAuth, rateLimit(30, 60000), (req, res) => {
  const existing = db.prepare('SELECT * FROM bribe_reports WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Report not found' });

  const body = req.body;
  db.prepare(`UPDATE bribe_reports SET
    constituency = ?, district = ?, department = ?, service = ?,
    amount = ?, date = ?, description = ?, office_name = ?, officer_name = ?,
    status = ?, admin_notes = ?, updated_at = ?
    WHERE id = ?`).run(
    (body.constituency || existing.constituency).trim(),
    (body.district || existing.district).trim(),
    (body.department || existing.department).trim(),
    (body.service || existing.service).trim(),
    body.amount ? Math.round(Number(body.amount)) : existing.amount,
    body.date || existing.date,
    (body.description !== undefined ? body.description : existing.description).trim(),
    (body.office_name !== undefined ? body.office_name : existing.office_name).trim(),
    (body.officer_name !== undefined ? body.officer_name : existing.officer_name).trim(),
    (body.status || existing.status || 'pending').trim(),
    (body.admin_notes || existing.admin_notes || '').trim(),
    new Date().toISOString(),
    req.params.id
  );
  const updated = db.prepare('SELECT * FROM bribe_reports WHERE id = ?').get(req.params.id);
  res.json({ success: true, report: updated });
});

// ── Admin: Delete bribe report ──
app.delete('/api/admin/bribe-reports/:id', adminAuth, rateLimit(30, 60000), (req, res) => {
  const existing = db.prepare('SELECT * FROM bribe_reports WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Report not found' });
  db.prepare('DELETE FROM bribe_reports WHERE id = ?').run(req.params.id);
  res.json({ success: true, message: 'Bribe report deleted', id: req.params.id });
});

// ── Admin: List all civic issues (paginated, with search) ──
app.get('/api/admin/civic-issues', adminAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const offset = parseInt(req.query.offset) || 0;
  const search = (req.query.search || '').trim();
  const status = (req.query.status || '').trim();

  let sql = 'SELECT * FROM civic_issues WHERE 1=1';
  let countSql = 'SELECT COUNT(*) as cnt FROM civic_issues WHERE 1=1';
  const params = [];

  if (search) {
    sql += ' AND (id LIKE ? OR constituency LIKE ? OR district LIKE ? OR category LIKE ? OR description LIKE ?)';
    countSql += ' AND (id LIKE ? OR constituency LIKE ? OR district LIKE ? OR category LIKE ? OR description LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s, s);
  }

  if (status) {
    sql += ' AND status = ?';
    countSql += ' AND status = ?';
    params.push(status);
  }

  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  const issues = db.prepare(sql).all(...params, limit, offset);
  const total = db.prepare(countSql).get(...params).cnt;
  res.json({ issues, total, limit, offset });
});

// ── Admin: Update civic issue ──
app.put('/api/admin/civic-issues/:id', adminAuth, rateLimit(30, 60000), (req, res) => {
  const existing = db.prepare('SELECT * FROM civic_issues WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Issue not found' });

  const body = req.body;
  db.prepare(`UPDATE civic_issues SET
    category = ?, description = ?, constituency = ?, district = ?,
    photo_url = ?, lat = ?, lng = ?,
    status = ?, admin_notes = ?, updated_at = ?
    WHERE id = ?`).run(
    (body.category || existing.category).trim(),
    (body.description || existing.description).trim(),
    (body.constituency || existing.constituency).trim(),
    (body.district || existing.district).trim(),
    (body.photo_url !== undefined ? body.photo_url : existing.photo_url).trim(),
    body.lat ? parseFloat(body.lat) : existing.lat,
    body.lng ? parseFloat(body.lng) : existing.lng,
    (body.status || existing.status || 'pending').trim(),
    (body.admin_notes || existing.admin_notes || '').trim(),
    new Date().toISOString(),
    req.params.id
  );
  const updated = db.prepare('SELECT * FROM civic_issues WHERE id = ?').get(req.params.id);
  res.json({ success: true, issue: updated });
});

// ── Admin: Delete civic issue ──
app.delete('/api/admin/civic-issues/:id', adminAuth, rateLimit(30, 60000), (req, res) => {
  const existing = db.prepare('SELECT * FROM civic_issues WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Issue not found' });
  db.prepare('DELETE FROM civic_issues WHERE id = ?').run(req.params.id);
  res.json({ success: true, message: 'Civic issue deleted', id: req.params.id });
});

// ── Admin: Stats overview ──
app.get('/api/admin/stats', adminAuth, (req, res) => {
  const bribeTotal = db.prepare('SELECT COUNT(*) as cnt FROM bribe_reports').get().cnt;
  const civicTotal = db.prepare('SELECT COUNT(*) as cnt FROM civic_issues').get().cnt;
  const bribeAmount = db.prepare('SELECT COALESCE(SUM(amount),0) as total FROM bribe_reports').get().total;

  const bribeByStatus = db.prepare('SELECT status, COUNT(*) as cnt FROM bribe_reports GROUP BY status ORDER BY cnt DESC').all();
  const civicByStatus = db.prepare('SELECT status, COUNT(*) as cnt FROM civic_issues GROUP BY status ORDER BY cnt DESC').all();
  const bribeByDept = db.prepare('SELECT department, COUNT(*) as cnt FROM bribe_reports GROUP BY department ORDER BY cnt DESC LIMIT 10').all();
  const civicByCat = db.prepare('SELECT category, COUNT(*) as cnt FROM civic_issues GROUP BY category ORDER BY cnt DESC').all();

  const recentBribes = db.prepare('SELECT id, constituency, department, amount, status, created_at FROM bribe_reports ORDER BY created_at DESC LIMIT 5').all();
  const recentCivic = db.prepare('SELECT id, constituency, category, status, created_at FROM civic_issues ORDER BY created_at DESC LIMIT 5').all();

  res.json({
    overview: { bribeTotal, civicTotal, bribeAmount },
    bribeByStatus, civicByStatus, bribeByDept, civicByCat,
    recentBribes, recentCivic
  });
});

// ── Add status column if not exists (migration) ─────────────────────
try { db.exec("ALTER TABLE bribe_reports ADD COLUMN status TEXT DEFAULT 'pending'"); } catch(e) {}
try { db.exec("ALTER TABLE bribe_reports ADD COLUMN admin_notes TEXT DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE bribe_reports ADD COLUMN updated_at TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE civic_issues ADD COLUMN status TEXT DEFAULT 'pending'"); } catch(e) {}
try { db.exec("ALTER TABLE civic_issues ADD COLUMN admin_notes TEXT DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE civic_issues ADD COLUMN updated_at TEXT"); } catch(e) {}

// ── Catch-all: serve SPA for /admin/* paths ──────────────────────────
app.get('/admin-login', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'));
});
app.get('/admin', (req, res) => {
  res.redirect('/admin-login');
});

// ── Start ───────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  const stats = getDbStats();
  console.log(`✅ TN Civic Portal running on http://0.0.0.0:${PORT}`);
  console.log(`📁 SQLite DB: ${DB_PATH}`);
  console.log(`📊 Records: ${stats.bribe_reports} bribes, ${stats.civic_issues} civic issues`);
  console.log(`💾 DB size: ${(stats.db_size_bytes / 1024).toFixed(1)} KB`);
});
