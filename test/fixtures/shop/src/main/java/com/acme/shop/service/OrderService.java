package com.acme.shop.service;
import com.acme.shop.web.*;
import java.util.List;
public interface OrderService {
    List<OrderDto> findAll(String status);
    OrderDto get(Long id);
    OrderDto create(CreateOrderRequest req);
    void cancel(Long id);
}
