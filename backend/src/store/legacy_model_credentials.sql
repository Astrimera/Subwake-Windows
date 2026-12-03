-- Imported legacy keys cannot be distinguished from keys re-entered for those
-- same entries. Ask for fresh credentials on affected standalone models once.
UPDATE models SET secret=NULL,key_epoch=lower(hex(randomblob(16)))
WHERE service_id IS NULL AND secret IS NOT NULL
  AND id IN (SELECT import_id FROM legacy_imports);
