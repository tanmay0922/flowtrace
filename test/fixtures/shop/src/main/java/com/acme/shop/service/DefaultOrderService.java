package com.acme.shop.service;
import com.acme.shop.repo.OrderRepository;
import com.acme.shop.repo.AuditRepository;
import com.acme.shop.model.Order;
import com.acme.shop.web.*;
import org.springframework.context.annotation.Primary;
import org.springframework.stereotype.Service;
import java.util.List;

@Service
@Primary
public class DefaultOrderService implements OrderService {
    private final OrderRepository orders;
    private final PricingService pricing;
    private final AuditRepository audit;

    public DefaultOrderService(OrderRepository orders, PricingService pricing, AuditRepository audit) { this.orders = orders; this.pricing = pricing; this.audit = audit; }

    public List<OrderDto> findAll(String status) { return orders.findByStatus(status).stream().map(this::toDto).toList(); }
    public OrderDto get(Long id) { return toDto(orders.findById(id).orElseThrow()); }
    public OrderDto create(CreateOrderRequest req) {
        Order o = new Order();
        o.setTotal(pricing.priceFor(req));
        return toDto(orders.save(o));
    }
    public void cancel(Long id) { Order o = orders.findById(id).orElseThrow(); o.setStatus("CANCELLED"); orders.save(o); audit.record(id, "CANCEL"); }
    private OrderDto toDto(Order o) { return new OrderDto(o.getId(), o.getCustomerName(), o.getStatus(), o.getTotal()); }
}
