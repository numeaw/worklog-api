require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const { broadcast, pushTo, getProfile } = require('./line_broadcast');



const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// index.js (ส่วนบน)
const path = require('path');
const multer = require('multer');

// ตั้งค่าการเชื่อมต่อ MySQL
const pool = mysql.createPool({
  host: 'localhost',
  user: 'worklog',
  password: 'StrongPass#123',
  database: 'worklog',
  waitForConnections: true,
  connectionLimit: 10,
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`API running at http://localhost:${PORT}`);
  // เช็คและย้ายงานที่ครบ 3 เดือนทันทีเมื่อเริ่มรัน API
  archiveOldTasksOnce();
});
// Health check
app.get('/api/health', (req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

// สร้างตารางถ้ายังไม่มี
(async () => {
  const conn = await pool.getConnection();
  await conn.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      title       VARCHAR(255) NOT NULL,
      detail      TEXT NULL,
      status_id   INT NULL,
      assigner    VARCHAR(255) NULL,
      assigned_at DATETIME NULL,
      court_id    INT NULL,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  conn.release();
})();

//-----------------------------------------------------------------
//TABLE tasks
// ดึงทั้งหมด
/*app.get('/api/tasks', async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM tasks ORDER BY id DESC');
  res.json(rows);
});*/


// ดึงทั้งหมด + แนบไฟล์ในตัว
app.get('/api/tasks', async (req, res) => {
  try {
    // รับพารามิเตอร์ช่วงวันแบบ YYYY-MM-DD
    const { finished_from, finished_to, assigned_from, assigned_to } = req.query;

    const conds = [];
    const params = [];

    // กรองช่วงวันที่ "เสร็จงาน"
    if (finished_from) { conds.push('DATE(t.finished_at) >= ?'); params.push(finished_from); }
    if (finished_to) { conds.push('DATE(t.finished_at) <= ?'); params.push(finished_to); }

    // ✅ ใหม่: กรองช่วงวันที่ "รับงาน"
    if (assigned_from) { conds.push('DATE(t.assigned_at) >= ?'); params.push(assigned_from); }
    if (assigned_to) { conds.push('DATE(t.assigned_at) <= ?'); params.push(assigned_to); }

    const where = conds.length ? ('WHERE ' + conds.join(' AND ')) : '';

    // 1) ดึง tasks + ชื่อสถานะ (+ นับวันทำงาน)
    const [tasks] = await pool.query(`
      SELECT 
        t.*,
        s.name_th AS status_name,
        (SELECT COUNT(*) FROM task_work_logs w WHERE w.task_id = t.id) AS work_days
      FROM tasks t
      LEFT JOIN status s ON s.id = t.status_id
      ${where}
      ORDER BY t.assigned_at DESC
    `, params);   // ⬅️ สำคัญ: ส่ง params เข้าไปด้วย

    if (!tasks.length) return res.json([]);

    // 2) ดึง attachments ของทุก task ทีเดียว
    const ids = tasks.map(t => t.id);
    const [atts] = await pool.query(`
      SELECT id, task_id, file_name, file_path, mime_type, size, created_at
      FROM task_attachments
      WHERE task_id IN ( ${ids.map(() => '?').join(',')} )
      ORDER BY id DESC
    `, ids);

    // 3) map ใส่ใน tasks
    const byTask = new Map();
    tasks.forEach(t => { t.attachments = []; byTask.set(t.id, t); });
    for (const a of atts) {
      const t = byTask.get(a.task_id);
      if (t) t.attachments.push({
        id: a.id,
        file_name: a.file_name,
        file_path: a.file_path,
        mime_type: a.mime_type,
        size: a.size,
        created_at: a.created_at
      });
    }

    res.json(tasks);
  } catch (e) {
    console.error('GET /api/tasks error:', e);
    res.status(500).json({ error: 'Load tasks failed' });
  }
});



// เพิ่ม
/*app.post('/api/tasks', async (req, res) => {
  try {
    const { title, detail, status_id, assigner, assigned_at } = req.body;

    // 1) สร้าง task
    const [result] = await pool.query(`
      INSERT INTO tasks (title, detail, status_id, assigner, assigned_at)
      VALUES (?, ?, ?, ?, ?)
    `, [title, detail || null, status_id || null, assigner || null, assigned_at || null]);

    const taskId = result.insertId;

    // 2) บันทึก log แรก (old_status_id = NULL → สถานะตั้งต้น)
    if (status_id) {
      await pool.query(`
        INSERT INTO task_status_logs (task_id, old_status_id, new_status_id)
        VALUES (?, NULL, ?)
      `, [taskId, status_id]);
    }

    // 3) ส่งข้อมูลกลับ
    const [rows] = await pool.query(`
      SELECT t.*, s.name_th AS status_name
      FROM tasks t
      LEFT JOIN status s ON s.id = t.status_id
      WHERE t.id = ?
    `, [taskId]);

    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('POST /api/tasks error:', err);
    res.status(500).json({ error: 'Create task failed' });
  }
});*/

// แก้ไข
app.put('/api/tasks/:id', async (req, res) => {
  const { id } = req.params;
  const { title, detail, status_id, assigner, assigned_at, court_id } = req.body;

  try {
    const [currRows] = await pool.query('SELECT * FROM tasks WHERE id=?', [id]);
    const cur = currRows[0];
    if (!cur) return res.status(404).json({ error: 'Not found' });

    const newTitle     = (title      !== undefined) ? title            : cur.title;
    const newDetail    = (detail     !== undefined) ? detail           : cur.detail;
    const newStatusId  = (status_id  !== undefined) ? Number(status_id): cur.status_id;
    const newAssigner  = (assigner   !== undefined) ? assigner         : cur.assigner;
    const newAssigned  = (assigned_at!== undefined) ? assigned_at      : cur.assigned_at;
    const newCourtId   = (court_id   !== undefined) ? Number(court_id) : cur.court_id;

    // เสร็จงาน = 6 (ตรรกะเดิม)
    const becameDone = (newStatusId === 6) && (cur.status_id !== 6);
    const leftDone   = (newStatusId !== 6) && (cur.status_id === 6);

    // <<< ใหม่: ถ้าเพิ่งเปลี่ยนเป็น "รอเทส" (id = 4) >>>
    const WAIT_TEST = 4;
    const becameWaitTest = (newStatusId === WAIT_TEST) && (cur.status_id !== WAIT_TEST);

    // อัปเดตงาน
    await pool.query(
      `UPDATE tasks
         SET title=?, detail=?, status_id=?, assigner=?, assigned_at=?, court_id=?,
             ${becameDone ? 'finished_at = NOW(),' : (leftDone ? 'finished_at = NULL,' : '')}
             updated_at=NOW()
       WHERE id=?`,
      [newTitle, newDetail, newStatusId, newAssigner, newAssigned, newCourtId, id]
    );

    // log เปลี่ยนสถานะ
    if (newStatusId !== cur.status_id) {
      await pool.query(
        `INSERT INTO task_status_logs (task_id, old_status_id, new_status_id)
         VALUES (?, ?, ?)`,
        [id, cur.status_id, newStatusId]
      );
    }

    // แจ้ง LINE เมื่อเข้ารอเทส
    if (becameWaitTest) {
      const msg =
      `🌟แก้ไขเสร็จแล้ว ทดสอบได้เลยค่ะ
      ✅ หน้าจอ:  ${title || '-'}
      ✅ รายละเอียด: ${newDetail || '-'}
      ✅ ผู้ให้งาน: ${newAssigner || '-'}`;
      try { await broadcast(msg); }
      catch (e) { console.error('LINE broadcast error:', e?.response?.data || e.message); }
    }

    const [rows] = await pool.query(
      `SELECT t.*, s.name_th AS status_name
         FROM tasks t
         LEFT JOIN status s ON s.id = t.status_id
        WHERE t.id=?`,
      [id]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('PUT /api/tasks/:id error:', err);
    res.status(500).json({ error: 'Update task failed' });
  }
});




// ลบ
app.delete('/api/tasks/:id', async (req, res) => {
  const id = req.params.id;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // ลบ logs ที่อ้างถึง task นี้
    await conn.query('DELETE FROM task_status_logs WHERE task_id = ?', [id]);

    // ถ้ามีแนบไฟล์
    await conn.query('DELETE FROM task_attachments WHERE task_id = ?', [id]);

    // ลบตัว task
    await conn.query('DELETE FROM tasks WHERE id = ?', [id]);

    await conn.commit();
    res.status(204).end();
  } catch (err) {
    await conn.rollback();
    console.error('DELETE /api/tasks error:', err);
    res.status(500).json({ error: 'Failed to delete task' });
  } finally {
    conn.release();
  }
});


//เก็บ log
app.get('/api/tasks/:id/logs', async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query(`
      SELECT l.id, l.task_id, l.old_status_id, so.name_th AS old_status_name, so.name_th AS old_status_code,
             l.new_status_id, sn.name_th AS new_status_name, sn.name_th AS new_status_code,
             l.changed_at, l.changed_by
      FROM task_status_logs l
      LEFT JOIN status so ON so.id = l.old_status_id
      LEFT JOIN status sn ON sn.id = l.new_status_id
      WHERE l.task_id = ?
      ORDER BY l.changed_at DESC, l.id DESC
    `, [id]);
    res.json(rows);
  } catch (err) {
    console.error('GET /api/tasks/:id/logs error:', err);
    res.status(500).json({ error: 'Load logs failed' });
  }
});
// แตะงานวันนี้ (อัปเดต updated_at = NOW())
// ทำเครื่องหมายว่า "ทำวันนี้"
app.post('/api/tasks/:id/touch-today', async (req, res) => {
  const { id } = req.params;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    await conn.query('UPDATE tasks SET updated_at = NOW() WHERE id=?', [id]);

    await conn.query(
      `INSERT INTO task_work_logs (task_id, worked_date)
       VALUES (?, CURDATE())
       ON DUPLICATE KEY UPDATE worked_date = VALUES(worked_date)`,
      [id]
    );

    const [[task]] = await conn.query('SELECT updated_at, finished_at FROM tasks WHERE id=?', [id]);
    const [[{ days_total }]] = await conn.query(
      'SELECT COUNT(*) AS days_total FROM task_work_logs WHERE task_id=?', [id]
    );

    let days_until_done = null;
    if (task?.finished_at) {
      const [[row]] = await conn.query(
        `SELECT COUNT(*) AS days_until_done
           FROM task_work_logs
          WHERE task_id=?
            AND worked_date <= DATE(?)`,
        [id, task.finished_at]
      );
      days_until_done = row?.days_until_done ?? 0;
    }

    await conn.commit();
    res.json({
      ok: true, updated_at: task?.updated_at, finished_at: task?.finished_at,
      days_total, days_until_done
    });
  } catch (e) {
    await conn.rollback();
    console.error('POST /api/tasks/:id/touch-today error:', e);
    res.status(500).json({ error: 'Touch today failed' });
  } finally {
    conn.release();
  }
});


// POST /api/tasks/:id/workdays   body: { date?: 'YYYY-MM-DD', note?: string }
app.post('/api/tasks/:id/workdays', async (req, res) => {
  const { id } = req.params;
  const { date, note } = req.body || {};
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // ถ้าไม่ส่ง date มา ใช้วันนี้
    const sqlDate = date || null;
    const [[{ d }]] = await conn.query('SELECT IFNULL(?, CURDATE()) AS d', [sqlDate]);

    await conn.query(
      `INSERT INTO task_work_logs (task_id, worked_date, note)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE note = VALUES(note)`,
      [id, d, note || null]
    );

    await conn.query('UPDATE tasks SET updated_at = NOW() WHERE id=?', [id]);

    await conn.commit();
    res.json({ ok: true, worked_date: d });
  } catch (e) {
    await conn.rollback();
    console.error('POST /api/tasks/:id/workdays error:', e);
    res.status(500).json({ error: 'Add work day failed' });
  } finally {
    conn.release();
  }
});
// GET /api/tasks/:id/workdays  → คืน {days: ['2025-08-31',...], days_total, days_until_done}
app.get('/api/tasks/:id/workdays', async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query(
      `SELECT worked_date, note FROM task_work_logs WHERE task_id=? ORDER BY worked_date ASC`,
      [id]
    );
    const [[{ days_total }]] = await pool.query(
      `SELECT COUNT(*) AS days_total FROM task_work_logs WHERE task_id=?`, [id]
    );
    const [[task]] = await pool.query(
      `SELECT finished_at FROM tasks WHERE id=?`, [id]
    );

    let days_until_done = null;
    if (task?.finished_at) {
      const [[row]] = await pool.query(
        `SELECT COUNT(*) AS days_until_done
           FROM task_work_logs
          WHERE task_id=?
            AND worked_date <= DATE(?)`,
        [id, task.finished_at]
      );
      days_until_done = row?.days_until_done ?? 0;
    }

    res.json({
      days: rows.map(r => ({ date: r.worked_date, note: r.note })),
      days_total,
      days_until_done,
      finished_at: task?.finished_at || null
    });
  } catch (e) {
    console.error('GET /api/tasks/:id/workdays error:', e);
    res.status(500).json({ error: 'Load work days failed' });
  }
});


//-----------------------------------------------------------------
//-----------------------------------------------------------------
//TABLE status
// GET /api/status  → ดึงสถานะทั้งหมด
app.get('/api/status', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name_th FROM status'
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /api/status error:', err);
    res.status(500).json({ error: 'Cannot load status list' });
  }
});

// (ทางเลือก) GET /api/status/:code  → ดึงสถานะรายตัวตาม code (เช่น /api/status/doing)
app.get('/api/status/:code', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, code, name_th, name_en FROM status WHERE code = ? LIMIT 1',
      [req.params.code]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('GET /api/status/:code error:', err);
    res.status(500).json({ error: 'Cannot load status item' });
  }
});
//-----------------------------------------------------------------
//แนบไฟล์
// โฟลเดอร์เก็บไฟล์
const uploadDir = path.join(__dirname, 'uploads');

// ตั้งค่า multer
const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => {
    const ts = Date.now();
    const safe = file.originalname.replace(/\s+/g, '_');
    cb(null, `${ts}_${safe}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB/ไฟล์
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Only images allowed'));
    cb(null, true);
  }
});

// ให้เสิร์ฟไฟล์คงที่
// POST /api/tasks  (fields + files[])
app.use('/uploads', express.static(uploadDir));

app.post('/api/tasks', upload.array('files', 10), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { title, detail, status_id, assigner, assigned_at, court_id } = req.body || {};
    const files = req.files || [];
    if (!title) return res.status(400).json({ error: 'title is required' });

    // แปลงชนิดให้ชัวร์
    const statusId = status_id != null ? Number(status_id) : null;
    const courtId = court_id != null ? Number(court_id) : null;

    await conn.beginTransaction();

    // 1) INSERT task (6 คอลัมน์ = 6 placeholder)
    const [result] = await conn.query(
      `INSERT INTO tasks (title, detail, status_id, assigner, assigned_at, court_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [title, detail || null, statusId, assigner || null, assigned_at || null, courtId]
    );
    const taskId = result.insertId;

    // 2) แนบไฟล์ (ถ้ามี)
    if (files.length) {
      const vals = files.map(f => [
        taskId,
        f.originalname,
        `/uploads/${f.filename}`,
        f.mimetype,
        f.size,
      ]);
      await conn.query(
        `INSERT INTO task_attachments (task_id, file_name, file_path, mime_type, size)
         VALUES ?`,
        [vals]
      );
    }

    // 3) log สถานะตั้งต้น (ถ้ามี)
    if (statusId) {
      await conn.query(
        `INSERT INTO task_status_logs (task_id, old_status_id, new_status_id)
         VALUES (?, NULL, ?)`,
        [taskId, statusId]
      );
    }

    await conn.commit();

    // 4) ส่งแถวที่สร้างกลับ
    const [rows] = await conn.query(
      `SELECT t.*, s.name_th AS status_name
         FROM tasks t
         LEFT JOIN status s ON s.id = t.status_id
        WHERE t.id = ?`,
      [taskId]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    await conn.rollback();
    console.error('Create task with files failed:', err);
    res.status(500).json({ error: 'Create task failed' });
  } finally {
    conn.release();
  }
});


// POST /api/tasks/:id/attachments  (files[])
app.post('/api/tasks/:id/attachments', upload.array('files', 10), async (req, res) => {
  const { id } = req.params;
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'No files' });

  try {
    const vals = files.map(f => [id, f.originalname, `/uploads/${f.filename}`, f.mimetype, f.size]);
    await pool.query(`
      INSERT INTO task_attachments (task_id, file_name, file_path, mime_type, size)
      VALUES ?
    `, [vals]);
    await pool.query(
      'UPDATE tasks SET updated_at = NOW() WHERE id = ?',
      [id]
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// GET /api/tasks/:id/attachments
app.get('/api/tasks/:id/attachments', async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query(`
      SELECT id, file_name, file_path, mime_type, size, created_at
      FROM task_attachments
      WHERE task_id=?
      ORDER BY id DESC
    `, [id]);
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Load attachments failed' });
  }
});

//-----------------------------------------------------------------
// GET /api/tasks/worked-today  → คืน [task_id, ...] ที่มี worked_date = วันนี้
app.get('/api/tasks/worked-today', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT DISTINCT task_id
      FROM task_work_logs
      WHERE worked_date = CURDATE()
    `);
    res.json(rows.map(r => r.task_id));
  } catch (e) {
    console.error('GET /api/tasks/worked-today error:', e);
    res.status(500).json({ error: 'Load worked today failed' });
  }
});
//--------------------------------------
async function archiveOldTasksOnce() {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // ดึงเฉพาะงานที่:
    // - เสร็จแล้ว (status_id = 6 และ finished_at ไม่ว่าง)
    // - เกิน 3 เดือนนับจากวันนี้
    // - ยังไม่ถูก archive มาก่อน (NOT EXISTS)
    const [rows] = await conn.query(`
      SELECT t.*
      FROM tasks t
      WHERE t.status_id = 6
        AND t.finished_at IS NOT NULL
        AND DATE(t.finished_at) < DATE_SUB(CURDATE(), INTERVAL 3 MONTH)
        AND NOT EXISTS (
          SELECT 1 FROM archived_tasks a WHERE a.task_id = t.id
        )
    `);

    if (!rows.length) {
      await conn.rollback();
      console.log('[BOOT-ARCHIVE] ไม่มีงานครบ 3 เดือนให้ย้าย');
      return;
    }

    // คัดลอกไป archived_tasks
    const vals = rows.map(r => [
      r.id, r.title, r.detail, r.status_id, r.assigner,
      r.assigned_at, r.finished_at, r.created_at
    ]);

    await conn.query(`
      INSERT INTO archived_tasks
      (task_id, title, detail, status_id, assigner, assigned_at, finished_at, created_at)
      VALUES ?
    `, [vals]);

    // ลบออกจาก tasks (ถ้าต้องการ “คงไว้ไม่ลบ” ให้คอมเมนต์บล็อคนี้)
    await conn.query(
      `DELETE FROM tasks WHERE id IN (${rows.map(() => '?').join(',')})`,
      rows.map(r => r.id)
    );

    await conn.commit();
    console.log(`[BOOT-ARCHIVE] ย้ายงานเก่าแล้ว ${rows.length} รายการ`);
  } catch (e) {
    await conn.rollback();
    console.error('[BOOT-ARCHIVE] ERROR:', e);
  } finally {
    conn.release();
  }
}
//----------
app.get('/debug/line', async (req, res) => {
  try {
    await pushTo('U1101ea5b59b38f25c103dd8509e8a366', 'ทดสอบส่งแบบ push จาก Worklog API ✅');
    res.json({ ok: true });
  } catch (e) {
    console.error(e?.response?.data || e);
    res.status(500).json({
      error: 'LINE push failed',
      detail: e?.response?.data || String(e)
    });
  }
});

// ทดสอบ push ตรงไปยัง user เฉพาะ (ค่า default คือ U1101...)
app.get('/debug/line/push', async (req, res) => {
  const to = req.query.to || 'U1101ea5b59b38f25c103dd8509e8a366';
  try {
    const data = await pushTo(to, 'ทดสอบส่งแบบ push จาก Worklog API ✅');
    res.json({ ok: true, data });
  } catch (e) {
    console.error('push error:', e.message);
    res.status(500).json({ ok: false, error: JSON.parse(e.message) });
  }
});

// ตรวจสอบว่า userId นี้เป็นเพื่อนบอทหรือยัง (ไม่ได้แอดจะ 404)
app.get('/debug/line/profile', async (req, res) => {
  const userId = req.query.userId || 'U1101ea5b59b38f25c103dd8509e8a366';
  try {
    const profile = await getProfile(userId);
    res.json({ ok: true, profile });
  } catch (e) {
    console.error('profile error:', e.message);
    res.status(500).json({ ok: false, error: JSON.parse(e.message) });
  }
});



