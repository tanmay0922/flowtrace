import axios from 'axios';
import { useEffect, useState } from 'react';

const API = 'http://localhost:4000/api';

export default function BookPage({ id }) {
  const [book, setBook] = useState(null);
  useEffect(() => { axios.get(`${API}/books/${id}`).then((r) => setBook(r.data)); }, [id]);
  const save = (title) => axios.put(`${API}/books/${id}`, { title });
  const remove = () => axios.delete(`${API}/books/${id}`);   // no such route
  return <div onClick={() => save('x')} onDoubleClick={remove}>{book?.title}</div>;
}
