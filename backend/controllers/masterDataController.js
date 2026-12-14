const pool = require('../config/database');

function isAdmin(req) {
  return String(req.user && req.user.role || '').toLowerCase() === 'admin';
}

function customerDto(row) {
  return {
    id: row.id,
    customer_name: row.customer_name,
    customer_code: row.customer_code,
    customer_branch: row.customer_branch,
    region: row.region,
    timezone: row.timezone,
    jira_project_code: row.jira_project_code || null,
    inbound_csm_name: row.inbound_csm_name,
    outbound_csm_name: row.outbound_csm_name,
    environment_stage: row.environment_stage || null,
    is_internal: row.is_internal === 1 || row.is_internal === true,
    is_active: row.is_active === 1 || row.is_active === true,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function areaDto(row) {
  return {
    id: row.id,
    area_name: row.area_name,
    area_code: row.area_code,
    is_active: row.is_active === 1 || row.is_active === true,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function tagDto(row) {
  return {
    id: row.id,
    name: row.name,
    created_at: row.created_at
  };
}

const CUSTOMER_ENVIRONMENT_STAGES = new Set(['production', 'uat', 'development', 'on_hold']);

function makeCode(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .substring(0, 50);
}

const getMasterData = async (req, res) => {
  try {
    const [customerRows] = await pool.query(
      'SELECT * FROM customers WHERE is_active = 1 ORDER BY customer_name'
    );
    const [areaRows] = await pool.query(
      'SELECT * FROM area WHERE is_active = 1 ORDER BY area_name'
    );
    const [tagRows] = await pool.query(
      'SELECT * FROM incident_tags ORDER BY name'
    );
    res.json({
      success: true,
      data: {
        customers: customerRows.map(customerDto),
        areas: areaRows.map(areaDto),
        tags: tagRows.map(tagDto)
      }
    });
  } catch (error) {
    console.error('Get master data error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const createCustomer = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const name = String(req.body.customer_name || req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Customer name is required' });
    const code = String(req.body.customer_code || makeCode(name)).trim();
    const environmentStage = String(req.body.environment_stage || '').trim().toLowerCase();
    if (environmentStage && !CUSTOMER_ENVIRONMENT_STAGES.has(environmentStage)) {
      return res.status(400).json({ success: false, message: 'Environment stage must be one of production, uat, development, on_hold' });
    }
    const isInternal = Boolean(req.body.is_internal);
    const [result] = await pool.query(
      `INSERT INTO customers
       (customer_name, customer_code, customer_branch, region, timezone, environment_stage, is_internal, inbound_csm_name, outbound_csm_name, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name,
        code,
        req.body.customer_branch || null,
        req.body.region || null,
        req.body.timezone || null,
        environmentStage || null,
        isInternal,
        req.body.inbound_csm_name || null,
        req.body.outbound_csm_name || null,
        req.user.id,
        req.user.id
      ]
    );
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [result.insertId]);
    res.status(201).json({ success: true, data: customerDto(rows[0]) });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') return res.status(409).json({ success: false, message: 'A customer with this name or code already exists. Existing master data was not changed.' });
    console.error('Create customer error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const updateCustomerCsm = async (req, res) => {
  try {
    const inboundCsmName = String(req.body.inbound_csm_name || '').trim().slice(0, 255);
    await pool.query(
      'UPDATE customers SET inbound_csm_name = ?, updated_by = ? WHERE id = ?',
      [inboundCsmName || null, req.user.id, req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Customer not found' });
    res.json({ success: true, data: customerDto(rows[0]) });
  } catch (error) {
    console.error('Update customer CSM error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const updateCustomerLocation = async (req, res) => {
  try {
    const region = String(req.body.region || '').trim().slice(0, 100);
    const branch = String(req.body.customer_branch || '').trim().slice(0, 255);
    await pool.query(
      'UPDATE customers SET region = ?, customer_branch = ?, updated_by = ? WHERE id = ?',
      [region || null, branch || null, req.user.id, req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Customer not found' });
    res.json({ success: true, data: customerDto(rows[0]) });
  } catch (error) {
    console.error('Update customer location error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const updateCustomerEnvironmentStage = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const environmentStage = String(req.body.environment_stage || '').trim().toLowerCase();
    if (!CUSTOMER_ENVIRONMENT_STAGES.has(environmentStage)) {
      return res.status(400).json({ success: false, message: 'Environment stage must be one of production, uat, development, on_hold' });
    }
    await pool.query(
      'UPDATE customers SET environment_stage = ?, updated_by = ? WHERE id = ?',
      [environmentStage, req.user.id, req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Customer not found' });
    res.json({ success: true, data: customerDto(rows[0]) });
  } catch (error) {
    console.error('Update customer environment stage error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const updateCustomerInternalFlag = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const isInternal = Boolean(req.body.is_internal);
    await pool.query(
      'UPDATE customers SET is_internal = ?, updated_by = ? WHERE id = ?',
      [isInternal, req.user.id, req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Customer not found' });
    res.json({ success: true, data: customerDto(rows[0]) });
  } catch (error) {
    console.error('Update customer internal flag error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const deactivateCustomer = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const [refs] = await pool.query('SELECT COUNT(*) AS count FROM incidents WHERE customer_id = ? OR customer = (SELECT customer_name FROM customers WHERE id = ?)', [req.params.id, req.params.id]);
    if (refs[0].count > 0) return res.status(409).json({ success: false, message: 'Customer is referenced by incidents and was not deactivated' });
    await pool.query('UPDATE customers SET is_active = 0, updated_by = ? WHERE id = ?', [req.user.id, req.params.id]);
    res.json({ success: true });
  } catch (error) {
    console.error('Deactivate customer error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const createArea = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const name = String(req.body.area_name || req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Area name is required' });
    const code = String(req.body.area_code || makeCode(name)).trim();
    const [result] = await pool.query(
      `INSERT INTO area (area_name, area_code, created_by, updated_by)
       VALUES (?, ?, ?, ?)`,
      [name, code, req.user.id, req.user.id]
    );
    const [rows] = await pool.query('SELECT * FROM area WHERE id = ? LIMIT 1', [result.insertId]);
    res.status(201).json({ success: true, data: areaDto(rows[0]) });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') return res.status(409).json({ success: false, message: 'An area with this name or code already exists. Existing master data was not changed.' });
    console.error('Create area error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const deactivateArea = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const [refs] = await pool.query('SELECT COUNT(*) AS count FROM incidents WHERE area_id = ? OR area = (SELECT area_name FROM area WHERE id = ?)', [req.params.id, req.params.id]);
    if (refs[0].count > 0) return res.status(409).json({ success: false, message: 'Area is referenced by incidents and was not deactivated' });
    await pool.query('UPDATE area SET is_active = 0, updated_by = ? WHERE id = ?', [req.user.id, req.params.id]);
    res.json({ success: true });
  } catch (error) {
    console.error('Deactivate area error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const createIncidentTag = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const name = String(req.body.name || '').trim().slice(0, 50);
    if (!name) return res.status(400).json({ success: false, message: 'Tag name is required' });
    const [result] = await pool.query(
      'INSERT INTO incident_tags (name, created_by) VALUES (?, ?)',
      [name, req.user.id]
    );
    const [rows] = await pool.query('SELECT * FROM incident_tags WHERE id = ? LIMIT 1', [result.insertId]);
    res.status(201).json({ success: true, data: tagDto(rows[0]) });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') return res.status(409).json({ success: false, message: 'A tag with this name already exists.' });
    console.error('Create incident tag error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

// Customer and Internal are the two system tags the whole auto-classification
// feature depends on (see incidentController.resolveAutoTagId) — deleting
// either would silently break auto-tagging for every future incident, so
// they can never be removed here, only additional tags created afterward.
const CORE_INCIDENT_TAGS = new Set(['Customer', 'Internal']);

const deleteIncidentTag = async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Admin access required' });
  try {
    const [rows] = await pool.query('SELECT id, name FROM incident_tags WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Tag not found' });
    if (CORE_INCIDENT_TAGS.has(rows[0].name)) {
      return res.status(409).json({ success: false, message: `"${rows[0].name}" is a system tag required for auto-classification and cannot be deleted.` });
    }
    const [refs] = await pool.query('SELECT COUNT(*) AS count FROM incidents WHERE tag_id = ?', [req.params.id]);
    if (refs[0].count > 0) return res.status(409).json({ success: false, message: 'Tag is applied to incidents and was not deleted' });
    await pool.query('DELETE FROM incident_tags WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    console.error('Delete incident tag error:', error);
    res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

module.exports = { getMasterData, createCustomer, updateCustomerCsm, updateCustomerLocation, updateCustomerEnvironmentStage, updateCustomerInternalFlag, deactivateCustomer, createArea, deactivateArea, createIncidentTag, deleteIncidentTag };
