-- Keep original input bodies for request replay, without surfacing rewound turns
-- as failed sends. A previously applied input may have been detached by v20.
ALTER TABLE inputs ADD COLUMN rewound INTEGER NOT NULL DEFAULT 0;

UPDATE inputs SET rewound=1
WHERE message_seq IS NULL AND seq IN (
    SELECT json_extract(data, '$.input_seq') FROM events
    WHERE kind='input.applied' AND json_valid(data)
);

-- A partial catalog is not an explicit removal of the user's model or bindings.
CREATE TABLE unavailable_subscription_models (
    model_id TEXT PRIMARY KEY NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    missing_since INTEGER NOT NULL
);
