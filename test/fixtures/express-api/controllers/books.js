const bookService = require('../services/bookService');
const Book = require('../models/Book');

exports.list = async (req, res) => res.json(await bookService.search(req.query.q));
exports.get = async (req, res) => res.json(await Book.findById(req.params.id));
exports.update = async (req, res) => {
  const book = await Book.findById(req.params.id);
  book.title = req.body.title;
  await book.save();
  res.json(book);
};
exports.create = [validateBody, async (req, res) => {
  const book = new Book(req.body);
  await book.save();
  await bookService.audit(book.id, 'create');
  res.status(201).json(book);
}];

function validateBody(req, res, next) { return req.body?.title ? next() : res.sendStatus(400); }
