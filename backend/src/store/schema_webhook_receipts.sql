CREATE TABLE responsibility_webhook_receipts (
    responsibility_id TEXT NOT NULL REFERENCES responsibilities(id) ON DELETE CASCADE,
    delivery_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    response TEXT NOT NULL,
    PRIMARY KEY(responsibility_id, delivery_key)
) WITHOUT ROWID;
