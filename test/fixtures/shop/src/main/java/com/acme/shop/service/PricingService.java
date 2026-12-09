package com.acme.shop.service;
import com.acme.shop.web.CreateOrderRequest;
import org.springframework.stereotype.Service;
import java.math.BigDecimal;

@Service
public class PricingService {
    public BigDecimal priceFor(CreateOrderRequest req) { return priceFor(req, new BigDecimal("0.10")); }

    public BigDecimal priceFor(CreateOrderRequest req, BigDecimal discount) {
        DiscountCalculator calc = new DiscountCalculator(discount);
        return calc.apply(BigDecimal.TEN);
    }
}
