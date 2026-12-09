import { useEffect, useState } from 'react';
import { getOrder, cancelOrder, refundOrder } from '../api/orders';

export default function OrderPage({ id }: { id: number }) {
  const [order, setOrder] = useState<any>(null);
  useEffect(() => { getOrder(id).then((r) => setOrder(r.data)); }, [id]);
  const onCancel = () => cancelOrder(id);
  const onRefund = () => refundOrder(id);
  return (
    <div>
      <h1>{order?.customerName}</h1>
      <button onClick={onCancel}>Cancel</button>
      <button onClick={onRefund}>Refund</button>
    </div>
  );
}
