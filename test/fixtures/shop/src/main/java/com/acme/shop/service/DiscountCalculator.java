package com.acme.shop.service;

import java.math.BigDecimal;

public class DiscountCalculator {
    private final BigDecimal rate;
    public DiscountCalculator(BigDecimal rate) { this.rate = rate; }
    public BigDecimal apply(BigDecimal amount) { return amount.subtract(amount.multiply(rate)); }
    public BigDecimal getRate() { return rate; }
}
