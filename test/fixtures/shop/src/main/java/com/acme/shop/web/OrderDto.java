package com.acme.shop.web;
public record OrderDto(Long id, String customerName, String status, java.math.BigDecimal total) {}
