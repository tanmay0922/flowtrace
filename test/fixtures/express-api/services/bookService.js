const Book = require('../models/Book');
const { pool } = require('./db');
const { notify } = require('./mailer');   // file does not exist

async function search(q) {
  return Book.find(q ? { title: new RegExp(q, 'i') } : {});
}
async function audit(bookId, action) {
  await pool.query(`insert into book_audit (book_id, action) values ($1, $2)`, [bookId, action]);
}
module.exports = { search, audit };
