package com.acme.shop.repo;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class AuditRepository {
    private final JdbcTemplate jdbc;
    public AuditRepository(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    public void record(Long orderId, String action) {
        jdbc.update("""
            insert into order_audit (order_id, action, at)
            values (?, ?, now())
            """, orderId, action);
    }

    public Long lockNextPending() {
        return jdbc.queryForObject("select id from orders where status = 'PENDING' limit 1 for update skip locked", Long.class);
    }
}
