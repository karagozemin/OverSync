-- Covering indexes for scope-wide order history freshness:
-- MAX(updated_at) filtered by src_address or dst_address.
CREATE INDEX IF NOT EXISTS idx_orders_src_address_updated ON orders (src_address, updated_at);
CREATE INDEX IF NOT EXISTS idx_orders_dst_address_updated ON orders (dst_address, updated_at);
