package com.acme.shop.model;
import jakarta.persistence.*;
@Entity
@Table(name = "orders")
public class Order {
    @Id @GeneratedValue private Long id;
    @Column(name = "customer_name") private String customerName;
    private String status;
    private java.math.BigDecimal totalAmount;
    @Transient private String debugNote;
}
