import { pool } from '../services/db';
export async function me(req, res) {
  const { rows } = await pool.query('select id, email from app_users where id = $1', [req.user.id]);
  res.json(rows[0]);
}
