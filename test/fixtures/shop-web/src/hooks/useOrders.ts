import { useEffect, useState } from 'react';
import { ordersApi } from '@/api/orders';

export function useOrders(status?: string) {
  const [orders, setOrders] = useState([]);
  useEffect(() => { ordersApi.list(status).then((r) => setOrders(r.data)); }, [status]);
  return orders;
}
