import { useOrders } from '../hooks/useOrders';

export function OrdersList() {
  const orders = useOrders('OPEN');
  return <ul>{orders.map((o: any) => <li key={o.id}>{o.customerName}</li>)}</ul>;
}
