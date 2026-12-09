package com.acme.shop.service;
import com.acme.shop.web.*;
import org.springframework.stereotype.Service;
import java.util.List;
@Service
public class LegacyOrderService implements OrderService {
    public List<OrderDto> findAll(String status) { return List.of(); }
    public OrderDto get(Long id) { return null; }
    public OrderDto create(CreateOrderRequest req) { return null; }
    public void cancel(Long id) { }
}
