import { api } from './client';
import type { OrderDto } from '../types';

const API = import.meta.env.VITE_API_URL;

export const getOrder = (id: number) => api.get<OrderDto>(`/orders/${id}`);

export async function cancelOrder(id: number) {
  return fetch(`${API}/orders/${id}/cancel`, { method: 'POST' });
}

// Drift on purpose: the backend has no refund endpoint.
export function refundOrder(id: number) {
  return api.post(`/orders/${id}/refund`);
}

export const ordersApi = {
  list: (status?: string) => api.get<OrderDto[]>('/orders', { params: { status } }),
  create(body: { customerName: string; productIds: number[] }) {
    return api.post<OrderDto>('/orders', body);
  },
};
