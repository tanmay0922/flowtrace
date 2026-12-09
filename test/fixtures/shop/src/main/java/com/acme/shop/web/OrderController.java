package com.acme.shop.web;

import com.acme.shop.service.OrderService;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import java.util.List;

@RestController
@RequestMapping("${app.api-prefix}/orders")
public class OrderController {
    private final OrderService orderService;

    public OrderController(OrderService orderService) { this.orderService = orderService; }

    @GetMapping
    public List<OrderDto> list(@RequestParam(value = "status", required = false) String status) {
        return orderService.findAll(status);
    }

    @GetMapping("/{id}")
    public ResponseEntity<OrderDto> get(@PathVariable("id") Long orderId) {
        return ResponseEntity.ok(orderService.get(orderId));
    }

    @PostMapping
    public OrderDto create(@RequestBody CreateOrderRequest req) {
        return orderService.create(req);
    }

    @RequestMapping(value = "/{id}/cancel", method = RequestMethod.POST)
    public void cancel(@PathVariable Long id) { orderService.cancel(id); }
}
